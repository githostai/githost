// An agent's state as its page says it (journeys 3 and 6): running, asleep, stopped, failed and the
// rest, from what the page already read (its compact state, its newest session, its budget). The
// header says it in a line; the "On" card says why it isn't working and offers the one next act.
import { nextOf } from "./after-answer.ts";
import * as Ending from "@githost/auth/ending";
import { onMachine } from "@githost/auth/machine";
import * as Session from "@githost/auth/session";
import { causeRow, isCause } from "@githost/lib/causes";
import type { DeletedWith } from "@githost/lib/codespace-deleted";
import { unheardWhy } from "@githost/lib/unheard";
import type * as Started from "@githost/auth/started";
import type { AgentSession, AsleepWhy, Budget, Compact } from "../sessions";
import {
  type ClosedWindow,
  isOffline,
  type LostComputer,
} from "./away-computer.ts";
import { windowWords } from "./spoke-words.ts";

/** Its state as a StateLabel's state and word, since when, and why it isn't working. */
export interface AgentState {
  /** A StateLabel `session` state: running, asleep, exhausted, failed, none… */
  readonly state: string;
  /** The word, where it isn't the state's own ("Stopped", "Failed", "Retired"). */
  readonly label: string | undefined;
  /** Since when, or when it ended; null when nothing says. */
  readonly at: number | null;
  /** It's live: `at` is when it began, read "since". */
  readonly live: boolean;
  /** Since when nothing has taken its messages, though it's running: said beside Working. */
  readonly unheard?: number;
  /** Who stopped it, for a stop someone chose; null otherwise. */
  readonly by: string | null;
  /** Why it isn't working, in a person's words (a sentence); null when it's working or was stopped. */
  readonly why: string | null;
  /** The time that ends `why`'s sentence: when it looks again. */
  readonly whyAt?: number | undefined;
  /** When githost starts it again by itself (its Claude usage is back); absent when it won't. */
  readonly until?: number | null;
  /** The session it's about, for a link; null for none. */
  readonly session: string | null;
  /** The one act beside it: start it again, renew it, fund it, or nothing (githost wakes it itself). */
  readonly next: "restart" | "renew" | "fund" | "wait" | "none";
  /**
   * It stopped the same way several times in a row while it worked (Claude Code crashing, its machine
   * stopping, its tools never signing in to githost), and githost gave up waking it: a person starts it, by a press.
   */
  readonly keptFailing?: true;
  /** What puts it right before it's started again, where that's something to do elsewhere: a sentence. */
  readonly first?: string;
  /** Asleep on something that a message doesn't wake it from: what's sent waits until somebody starts it. */
  readonly sendWaits?: true;
  /** Claude refused the key it runs on: a person saves a new one, and where is the page's to say (githost#470). */
  readonly keyRefused?: true;
  /** Claude refused the sign-in its person saved for its Remote Control: they save another, in their own settings. */
  readonly signInRefused?: true;
  /** It waits for a place among its owner's agents running at once: its page says how many run (WaitingWhy). */
  readonly waiting?: true;
  /**
   * Its account reached a limit for the month on githost's machines (githost#739): nothing broke, and it carries on
   * by itself when that lifts. Its page says which limit, and who can raise it (LimitLine).
   */
  readonly limited?: true;
  /**
   * githost couldn't start it, for a cause that may pass, or it slept again without reading what it was woken for,
   * and githost tries again by itself at `until` (githost#815): there's
   * nothing to press meanwhile.
   */
  readonly trying?: true;
  /**
   * It waits for its computer, offline since `since`, and starts somewhere else at `movesAt` if it may; null:
   * nothing moves it by itself, so it goes on when the computer is back (githost#237).
   */
  readonly lost?: LostComputer;
  /**
   * Its computer is offline, and its session hasn't been given up: nothing there reads what's sent, and no Restart
   * helps (githost#926). `elsewhere`: it may start somewhere else before its computer is back.
   */
  readonly offline?: { readonly called: string; readonly elsewhere: boolean };
  /**
   * The codespace its last session was in was deleted, and what went with it (githost#860). Nothing failed; a start
   * begins a new conversation, and no message starts one.
   */
  readonly went?: DeletedWith;
  /**
   * Its last start ended before a conversation began in it, whatever ended it (githost#983): what it was asked, whole,
   * where the reader may read that. Null for nothing in words, for words too long to be kept whole, or not theirs to read.
   */
  readonly neverBegan?: {
    readonly asked: AskedBefore | null;
    /** That start was to go on with an earlier conversation, which is still there to go on with. */
    readonly goesOn?: true;
  };
  /** Its person stopped githost-runner on its computer while it worked: that computer, where it waits unless a press starts it elsewhere. */
  readonly stoppedOn?: string;
  /** A question open in its session holds it (githost#760): in the header's line, with the way to answer it. */
  readonly question?: OpenQuestion;
  /**
   * Nothing shows it has ever been at work, here or anywhere else: what it hasn't read waits until it's started,
   * and a message from someone who may start it does that (githost#813).
   */
  readonly unbegun?: true;
  /** Its last start was called off before it began, so nothing sent before that is on its way to it (githost#1156). */
  readonly calledOff?: true;
  /** With `unbegun`: it has nothing to run on yet, so nothing sent to it can start it (githost#870). */
  readonly noWay?: true;
  /**
   * Its start waits on its computer or codespace, or gave up waiting (`didnt`): nothing is waking, and its
   * header says what it waits for (AgentHead's `held`).
   */
  readonly held?: { readonly didnt: boolean };
  /**
   * Its session, ended since, was a Claude Code window on a person's own computer. No runner can go on from one, so a
   * message starts nothing: it waits until somebody types there or starts the agent (githost#818).
   */
  readonly windowEnded?: true;
  /**
   * Claude refused its last turn and its session is still up (githost#915), and what has it go on: `wake`, a press of
   * Wake or a message, which begins another turn there; `restart`, where nothing takes its messages; `model`, a start
   * on another model, since the one it has isn't there.
   */
  readonly refused?: "wake" | "restart" | "model";
  /** It reads as at work, and its session is only starting: it's on no step that a message waits behind (githost#1148). */
  readonly begins?: true;
}

/** What somebody asked of a start that never began: their words, who they are, and when. */
export interface AskedBefore {
  readonly words: string;
  readonly by: string | null;
  readonly at: number;
}

/**
 * `mine`: the viewer may answer it. `permission`: it asks whether it may do something. `signIn`: it's no question,
 * and nobody is signed in to Claude on its computer. `asleep`: nobody answered in time.
 */
export interface OpenQuestion {
  readonly mine: boolean;
  readonly permission: boolean;
  readonly signIn: boolean;
  readonly asleep: boolean;
}

/**
 * The question open in session `s`, as the viewer meets it: only the person who may answer it is told its kind, so
 * a kind says it's theirs. One it fell asleep on is theirs alone to hear of: anyone's message wakes it.
 */
export function questionOf(
  s: Pick<AgentSession, "state" | "asking"> | undefined,
): OpenQuestion | null {
  if (s === undefined || s.asking === null) return null;
  const mine = s.asking.for !== null;
  const asleep = s.state === "asleep";
  return (s.state === "running" || asleep) && (mine || !asleep)
    ? {
        mine,
        permission: s.asking.for === "permission prompt",
        signIn: s.asking.for === "sign-in",
        asleep,
      }
    : null;
}

/**
 * What holds it, as its header says it; `person` may answer, null where the page doesn't know them. `on` is the computer
 * or codespace its session is on, null where the page can't name it: whoever may answer has to go there.
 */
export function questionWords(
  q: OpenQuestion,
  person: string | null,
  on: string | null,
): string {
  if (!q.mine)
    return `It waits until ${person ?? "its person"} answers a question in its session.`;
  if (q.signIn)
    return `Nobody is signed in to Claude on ${on ?? "its computer"}. Sign in there, then write to it and it goes on.`;
  const what = q.permission ? "for your permission" : "you a question";
  return q.asleep
    ? `It asked ${what}, nobody answered, and it stopped waiting. Write to it and it goes on.`
    : `It's asking ${what} in its session${on === null ? "" : ` on ${on}`}, and waits until you answer there.`;
}

/** The causes that wait for the month to turn, or for the limit to be raised. */
export const MONTHLY: ReadonlySet<string> = new Set([
  "machine-minutes",
  "machine-limit",
]);

/** Between turns: resting, or waiting for something it started. */
export const atRest = (s: Pick<AgentState, "state">): boolean =>
  s.state === "done" || s.state === "waiting";

/** Whether what's sent waits until somebody starts it: no message wakes it, and nothing it's given does (causes.ts). */
const waitsForStart = (cause: string): boolean => {
  if (!isCause(cause)) return false;
  const row = causeRow(cause);
  return row.messageWakes !== true && row.onceGiven !== true;
};

/** The causes githost wakes a session from by itself until they come too often in a row (cut-ops.ts). */
const KEPT_FAILING: ReadonlySet<string> = new Set([
  "harness-failed",
  "machine-stopped",
]);

/**
 * What it waits for between turns, and the time that ends the sentence: how many and of which kind where its
 * plugin said, never a task's words. With nothing running, only when it looks again.
 */
function waitsWords(
  started: Started.Started | null,
  wakeAt: number | null,
): Pick<AgentState, "why" | "whyAt" | "until"> {
  if (started === null)
    return wakeAt === null
      ? { why: "It's waiting for something it started" }
      : { why: "It looks again by itself", whyAt: wakeAt };
  const { count, kind } = started;
  if (kind === "watch")
    return {
      why: `It's watching for ${count === 1 ? "something" : `${String(count)} things`} to change`,
      until: wakeAt,
    };
  // Whether a command ever ends isn't known, since a server is one too: only that it runs (githost/githost#981).
  if (kind === "command")
    return {
      why: `Its turn is over. ${count === 1 ? "A command it started is" : `${String(count)} commands it started are`} still running`,
      until: wakeAt,
    };
  const [one, many] =
    kind === "helper" ? ["a helper", "helpers"] : ["something", "things"];
  return {
    why: `It's waiting for ${count === 1 ? one : `${String(count)} ${many}`} it started`,
    until: wakeAt,
  };
}

export interface AgentStateFacts {
  readonly compact: Compact;
  /** Its newest session, live or ended; undefined where it never had one on githost. */
  readonly newest: AgentSession | undefined;
  readonly budget: Budget | null;
  /** Retired or revoked: what it is now, whatever its last session was. */
  readonly gone: "Retired" | "Revoked" | null;
  /**
   * When the viewer just funded it and auth answered `resumed` (the page's own redirect says so),
   * if that was under FUNDED_WORKING_MS ago: its session is being woken, so it reads Working
   * until it reports in, never Asleep beside a Wake that invites a second press (journey 6).
   * It reads Working: it is, from the person's side (githost#145).
   */
  readonly fundedAt?: number | null;
  readonly now?: number;
  /**
   * The name of the computer its current session is on, where the page's own runners say it's offline; null
   * where it's online, githost's, or not among them.
   */
  readonly off?: string | null;
  /** The name of the computer its newest session was on, where the page's own runners have it. */
  readonly lastOn?: string | null;
  /** It has a goal and has never had a session. */
  readonly unstarted?: boolean;
  /** That computer is the viewer's own: a stop of it was theirs. */
  readonly offMine?: boolean;
  /** Its computer went offline under it, from its sessions' list (auth's `lost`); null where it doesn't wait for one. */
  readonly lost?: LostComputer | null;
  /** The Claude Code window it's asleep in, and what to call the agent; null where auth names none. */
  readonly window?: (ClosedWindow & { readonly who: string }) | null;
}

/**
 * The name of the computer `s` is on, where `runners` (what the page already read) says it's offline; else null.
 */
export function offOf(
  s: Pick<AgentSession, "runner"> | undefined,
  runners: readonly {
    readonly id: string;
    readonly name: string;
    readonly online: boolean;
  }[],
): string | null {
  const r =
    s === undefined ? undefined : runners.find((x) => x.id === s.runner);
  return r !== undefined && !r.online ? r.name : null;
}

/**
 * Asleep on a computer that's off (`off`, offOf's): with nothing against it, or only its person having stopped
 * that computer (repo link-actor.ts stoppedWhy). Nothing reaching it wakes it until githost-runner runs there
 * again, so it's never said to be resting, or that a message wakes it. A computer that went offline without
 * a word (lostWhy) is its own case: a wake may start it elsewhere (githost#237).
 */
export const asleepOff = (
  s: Pick<AgentSession, "state" | "asleepWhy" | "queued">,
  off: string | null,
): boolean =>
  off !== null &&
  s.state === "asleep" &&
  s.queued !== true &&
  (s.asleepWhy === null ||
    // Its name is told only to those auth names it to (githost#994).
    s.asleepWhy.detail === `${off} was stopped by its person` ||
    s.asleepWhy.detail === "its computer was stopped by its person");

/**
 * What's said of an agent asleep on a computer that's off: its state's word, and what starts it again. `was`: at
 * rest it has nothing to go on with, so it's never said to; at work, `workingByYou` where the viewer stopped githost-runner
 * there themselves (githost#237).
 */
export const offWords = (
  off: string,
  was: "resting" | "working" | "workingByYou",
) => ({
  label: `Asleep: ${off} is off`,
  goesOn: {
    resting: `It reads what's sent to it once githost-runner runs on ${off} again`,
    working: `It goes on once githost-runner runs on ${off} again`,
    workingByYou: `You stopped githost-runner on ${off}. It carries on when you run it again`,
  }[was],
});

/** Whether an agent asleep on a computer that's off was at work as that stopped, for offWords. */
export const offWas = (
  s: Pick<AgentSession, "asleepWhy">,
  /** The computer is the viewer's own: a stop of it was theirs. */
  mine: boolean,
): "resting" | "working" | "workingByYou" =>
  s.asleepWhy === null ? "resting" : mine ? "workingByYou" : "working";

/** What an agent that starts away from `computer`, which is off, takes with it, and what stays there (githost#237).
 * `when`: how it gets there, as its page's own press says it. */
export const goesAlong = (computer: string, when: string): string =>
  `${when} it begins a new conversation, knowing what it was asked to do. Work it hadn't pushed from its repositories is saved only if ${computer} is back within a day, and its other files stay on ${computer}.`;

/**
 * How fast an agent answers when it's reached (githost#145; these numbers are
 * said on the pages, so they change here only): its first act within
 * `typicalMs` typically, `worstMs` at worst. A note past the first reads "on its way"; past the
 * second, githost failed to bring it back, and says so.
 */
export const REACH = { typicalMs: 15_000, worstMs: 60_000 } as const;

/** How long a resumed fund reads as Working before the session's own state is believed again. */
export const FUNDED_WORKING_MS = 2 * 60_000;

/** A resumed fund at `fundedAt` still reads as Working at `now`. */
export const fundedRecently = (fundedAt: number | null, now: number): boolean =>
  fundedAt !== null && now - fundedAt < FUNDED_WORKING_MS;

/**
 * Its session runs but nothing takes what's sent to it: githost failing it, not one message it has yet
 * to read ("Not read yet", which the message says itself). A list has room for this one word; the
 * agent's page says it beside Working. Renew (under More) is the act.
 */
export const UNHEARD = "Not getting messages";

/** It has never had a session: made, perhaps with a goal set, and nobody has started it. */
export const NOT_STARTED = "Not started";
/** Its last start ended with its codespace, before it began there (githost#983). */
const DIDNT_START = "Didn't start";
/** Somebody ended its start, or what it was asked for was over, before it began (githost#1156). */
const CALLED_OFF = "Called off";
/** Stopped, to whoever isn't told by whom or why. */
export const UNAVAILABLE = "Not available";

/** An asleep agent's state and word by what starts it again: funds, its Claude usage, or a person. */
const AGAINST: Readonly<
  Record<AsleepWhy["next"], Pick<AgentState, "state" | "label">>
> = {
  fund: { state: "exhausted", label: undefined },
  wait: { state: "exhausted", label: "Out of Claude usage" },
  restart: { state: "failed", label: "Failed" },
  renew: { state: "failed", label: "Failed" },
  none: { state: "failed", label: "Failed" },
};

const sentence = (s: string): string => s.charAt(0).toUpperCase() + s.slice(1);

/** What's said of an agent with nothing to run on, wherever its page says it (githost#870). */
export const needsAWay = (short: string): string =>
  `${short} needs a way to use Claude before it can start.`;

/**
 * What Restart does to the work in hand, said beside it before it's pressed (githost#388): the same on any machine.
 * `afresh`: somebody took it over since its conversation began, so its next one is new.
 */
export const restartWords = (short: string, afresh: boolean): string =>
  `Restart stops the step ${short} is on and anything it left running. Its files stay, and it ${afresh ? "begins a fresh conversation, on the same goal" : "goes on with the same conversation"}.`;

/** Of one that stopped getting messages only minutes ago: nothing's asked of anybody yet, as Home says too. Null once it needs a restart. */
export const soonBackWords = (since: number, now: number): string | null =>
  unheardWhy(since, now) === "recent"
    ? "Most agents get them again by themselves within minutes."
    : null;

const FRESH_SAID_MS = 86_400_000;

/**
 * Why a session couldn't go on with its last conversation, in a reader's words: githost-runner names the conversation
 * by its id, which tells a person nothing (githost#981).
 */
export const freshWords = (why: string): string =>
  /^no conversation \S+ in its folder$/.test(why)
    ? "that conversation is no longer on its computer"
    : why;

/**
 * Its session was to go on with its last conversation and couldn't, which only its machine finds out: said for a day,
 * with the machine's reason, since whoever pressed was told it would (githost#388).
 */
export const beganFresh = (
  short: string,
  s: {
    readonly resumes: string | null;
    readonly resumed: boolean | null;
    readonly freshWhy: string | null;
    readonly startedAt: number;
  },
  now: number,
): string | null =>
  s.resumes === null ||
  s.resumed !== false ||
  now - s.startedAt >= FRESH_SAID_MS
    ? null
    : `${short} couldn't go on with its last conversation${s.freshWhy === null ? "" : ` (${freshWords(s.freshWhy)})`}, so it began a fresh one, on the same goal.`;

/** Of an agent that came up for what waits for it, and went back to sleep first. */
export const WOKE_UNREAD =
  "It was woken, and went back to sleep before it read its messages";

/** Of a message to an agent githost is going to try again to start. */
export const TRYING_READS =
  "Not read yet. The agent reads this once githost has started it.";

/** Before writing to one githost is going to try again to start: what's sent has githost try sooner than it was going to. */
export const triesSooner = (who: string): string =>
  `Once you send this, githost tries to start ${who} again, within a minute or so.`;

/**
 * A message it hasn't read yet, in words that say why where its state does: wherever the page lists
 * one (the "On" card, the stream), so they agree. `sentAt`: when the message was sent. `wakes`: from somebody whose word
 * brings it back from rest, as a goal and a Not yet always are: two of two readers couldn't tell whether theirs had (githost#1114).
 */
export function notHeard(
  st: AgentState,
  sentAt: number,
  wakes = false,
  now = Date.now(),
): string {
  // Neither starts again by itself, and nothing sent to it since arrives (githost#200).
  if (st.label === "Retired") return "Not read before it retired";
  if (st.label === "Revoked")
    return "Not read. It's revoked, so it reads this only if it's restored and started.";
  if (st.noWay === true)
    return "Not read yet. It starts by itself, and reads this, once it has a way to use Claude.";
  if (st.calledOff === true)
    return "Not read, and it won't be unless you start it or write to it.";
  if (st.unbegun === true)
    return "Not read yet. It reads this once it's started.";
  if (st.went !== undefined)
    return "Not read yet. It reads this once it's started again.";
  if (st.windowEnded === true)
    return "Not read yet. It reads this once somebody types in its Claude Code window, or starts it.";
  if (st.question?.signIn === true)
    return "It can't answer this until you sign in to Claude on its computer.";
  if (st.question !== undefined && !st.question.asleep)
    return `Not read yet. It reads this once ${st.question.mine ? "you've answered its question" : "its question is answered"}.`;
  if (st.unheard !== undefined)
    return "Not read yet: nothing is taking its messages.";
  // Before what its session last said: at work or waking as githost last heard, it reads nothing there (githost#926).
  if (st.offline !== undefined && st.lost === undefined)
    return `Not read yet. It reads this once ${st.offline.called} is back${st.offline.elsewhere ? ", or when it starts somewhere else" : ""}.`;
  if (st.limited === true)
    return "Not read yet. It reads this when it carries on.";
  if (st.trying === true) return TRYING_READS;
  if (st.sendWaits === true)
    return "Not read yet. It reads this when it's started again.";
  // Held before it could start: on no step yet, though its session is the live one.
  if (st.held !== undefined)
    return st.held.didnt
      ? "Not read yet. It reads this when it's started again."
      : "Not read yet. It reads this once it starts.";
  if (st.begins === true)
    return "Not read yet. It's starting, and reads this once it has.";
  // Sent before it started, as what woke it was: it's on no step this waits behind (githost#200).
  if (st.state === "running")
    return st.at !== null && sentAt <= st.at
      ? "Not read yet. It has started, and reads this next."
      : "Not read yet. It reads this after the step it's on.";
  // Waking or starting, with nothing in its way: on its way, which a person waits through gladly (githost#230).
  if (st.state === "starting" && st.why === null)
    return "Not read yet. It's waking, and reads this as it starts.";
  // Its computer is offline (githost#237): nothing is waking there, so the line says what it waits for.
  if (st.lost !== undefined)
    return st.lost.movesAt === null
      ? `Not read yet. It reads this once ${st.lost.called} is back.`
      : `Not read yet. It reads this once ${st.lost.called} is back, or when it starts somewhere else.`;
  // Funding it wakes it; until then nothing does.
  if (st.state === "exhausted" && st.next === "fund")
    return "Not read yet. It reads this once it's funded.";
  if (wakes && st.why === null) {
    // Asleep it's woken, and between turns it reads it at once: either way it comes back for this.
    // A real agent begins within seconds, so past that it's no longer promised, as on Home (after-answer.ts).
    if (st.state === "done" && nextOf(sentAt, false, now) === "soon")
      return "Not read yet. This brings it back, and it reads this first.";
    // No session any more: a goal or a Not yet doesn't start one.
    if (st.state === "none")
      return "Not read yet. It reads this once it's started again.";
  }
  return "Not read yet";
}

/**
 * Asleep on a person's own machine with no runner there. githost hears nothing from it, which is as true of
 * a window that's open and cut off as of one that's closed, so it says no more than that (githost#167).
 */
export const CLOSED_THERE =
  "githost can't hear from Claude Code on its machine, and can't start it there. What you send waits until it's open and connected again";

export const WAITS_FOR_PLACE =
  "As many of its owner's agents are running as may at once. It starts by itself when one finishes or is stopped";

/**
 * Since when a session that's up has been between turns, as its plugin said at its last turn's end; null
 * while it's in one, or where nothing has said. What was said before it last came up is the turn before
 * that: whatever brought it up is on its way to it.
 */
export function restingSince(
  s: Pick<AgentSession, "state" | "since" | "usage"> | undefined,
): number | null {
  if (s?.state !== "running" || s.usage?.activity !== "idle") return null;
  const at = s.usage.activitySince;
  return at !== null && at >= s.since ? at : null;
}

/** Since when a session that's up has been in a turn, as its plugin said; null between turns, or where nothing has said. */
export function workingSince(
  s: Pick<AgentSession, "state" | "since" | "usage">,
): number | null {
  if (s.state !== "running" || s.usage?.activity !== "working") return null;
  const at = s.usage.activitySince;
  return at !== null && at >= s.since ? at : null;
}

/** The most of a runner's own words in the header's sentence; the session's page has them whole. */
const SAID_THERE = 400;

/**
 * A runner's own words as the end of a sentence: one line, with no period of their own. `on`: its computer's name, where
 * the reader may see it, since "this computer" read on a phone is the phone. What Claude Code said there is for whoever
 * looks into it, on the session's page.
 */
export function saidThere(detail: string, on: string | null): string {
  const line = detail
    .replace(/\s+/g, " ")
    .replace(/ ?\(Claude Code said: .*$/, "")
    .replace(/\b(?:this|the agent's) computer\b/g, on ?? "its computer")
    .replace(
      /\bRestart (?:the|that) computer\b/g,
      on === null ? "Restart that computer" : `Restart the computer ${on}`,
    )
    .trim()
    .replace(/\.$/, "");
  return line.length <= SAID_THERE ? line : `${line.slice(0, SAID_THERE)}…`;
}

export function agentState(f: AgentStateFacts): AgentState {
  const none = {
    at: null,
    live: false,
    by: null,
    why: null,
    session: null,
  } as const;
  if (f.gone !== null)
    return { ...none, state: "none", label: f.gone, next: "none" };
  const { budget, newest } = f;
  // The listing's copy lags its session by a few seconds: woken, the session runs again while the
  // listing still says asleep. The session's own state, when newer, is the one to say.
  const compact: Compact =
    newest !== undefined &&
    newest.id === f.compact.session &&
    f.compact.state === "asleep" &&
    (newest.state === "running" || newest.state === "starting") &&
    newest.since > (f.compact.since ?? 0)
      ? { ...f.compact, state: newest.state, since: newest.since }
      : f.compact;
  const funded = f.fundedAt ?? null;
  if (
    compact.state !== "none" &&
    (compact.state === "asleep" || budget?.exhausted === true) &&
    fundedRecently(funded, f.now ?? Date.now())
  )
    return {
      state: "running",
      label: "Working",
      at: funded,
      live: true,
      by: null,
      why: null,
      session: compact.session,
      next: "none",
    };
  if (compact.state !== "none") {
    // Out of budget is seen through its live session, as the session card says it.
    const out = budget?.exhausted === true && compact.state !== "stopping";
    // In the person's terms (githost#145): working, or resting between turns. Whether its
    // machine is up is githost's to manage, so asleep, starting and waking never show. Nothing
    // taking its messages is githost failing it, said beside it (`unheard`).
    const restingAt =
      newest?.id === compact.session ? restingSince(newest) : null;
    const word =
      restingAt === null &&
      (compact.state === "running" ||
        compact.state === "starting" ||
        compact.state === "unheard")
        ? "Working"
        : undefined;
    // A question open in its session: it isn't at work, whatever its turn says, nor failing to hear.
    const question =
      !out && newest?.id === compact.session ? questionOf(newest) : null;
    if (question !== null)
      return {
        state: "asking",
        label: question.mine ? "Waiting for you" : "Waiting for an answer",
        at: newest?.asking?.since ?? null,
        live: true,
        by: null,
        why: null,
        session: compact.session,
        next: "none",
        question,
      };
    // Claude refused its last turn, and its session is still up: it isn't resting or at work, and whether anything
    // takes its messages comes second (githost#915).
    const refused =
      !out &&
      newest?.id === compact.session &&
      (compact.state === "running" || compact.state === "unheard")
        ? newest.refused
        : null;
    if (refused !== null)
      return {
        ...AGAINST[refused.next],
        at: refused.at,
        live: true,
        by: null,
        why: sentence(refused.why),
        session: compact.session,
        next: refused.next,
        refused:
          refused.cause === "no-model"
            ? "model"
            : compact.state === "unheard"
              ? "restart"
              : "wake",
      };
    // Between turns with something it started still going (a background task, a wake it set): not resting,
    // since it goes on by itself when that finishes (githost#470).
    const started =
      !out && restingAt !== null && newest?.usage?.waits === "started"
        ? newest.usage
        : null;
    if (started !== null)
      return {
        state: "waiting",
        label: undefined,
        at: restingAt,
        live: true,
        by: null,
        ...waitsWords(started.started, started.wakeAt),
        session: compact.session,
        next: "none",
      };
    // Waiting for a place among its owner's agents running at once: not working yet, and nothing it did.
    if (!out && newest?.id === compact.session && newest.queued)
      return {
        state: "starting",
        label: "Waiting",
        at: compact.since,
        live: true,
        by: null,
        why: WAITS_FOR_PLACE,
        session: compact.session,
        next: "none",
        waiting: true,
      };
    // Asleep on a computer that went offline: nothing it did failed. It goes on there, or somewhere else once it
    // has waited (githost#237).
    const lost = f.lost ?? null;
    if (
      !out &&
      lost !== null &&
      newest?.id === compact.session &&
      compact.state === "asleep"
    )
      return {
        state: "waiting",
        label: undefined,
        at: compact.since,
        live: true,
        by: null,
        why: isOffline(lost, "Its"),
        session: compact.session,
        next: "none",
        lost,
      };
    // Asleep on a computer its person stopped: nothing wakes it until githost-runner runs there again.
    if (
      !out &&
      newest?.id === compact.session &&
      compact.state === "asleep" &&
      asleepOff(newest, f.off ?? null)
    ) {
      const words = offWords(f.off ?? "", offWas(newest, f.offMine === true));
      return {
        state: "asleep",
        label: words.label,
        at: compact.since,
        live: true,
        by: null,
        why: words.goesOn,
        session: compact.session,
        next: "none",
        ...(newest.asleepWhy === null || f.off == null
          ? {}
          : { stoppedOn: f.off }),
      };
    }
    // Asleep with something against it isn't resting: its last turn was refused, or it waits
    // on its Claude usage. Why is its session's to say, as its session page does.
    const against =
      !out && compact.state === "asleep" && newest?.id === compact.session
        ? newest.asleepWhy
        : null;
    if (against !== null)
      return {
        ...(MONTHLY.has(against.cause)
          ? {
              state: "asleep" as const,
              label: "Waiting",
              limited: true as const,
            }
          : Ending.isTrying(against)
            ? {
                state: "asleep" as const,
                label: "Waiting",
                trying: true as const,
              }
            : AGAINST[against.next]),
        at: compact.since,
        live: true,
        by: null,
        why: sentence(against.why),
        until: against.until,
        session: compact.session,
        next: against.next,
        ...(KEPT_FAILING.has(against.cause) && against.next === "restart"
          ? { keptFailing: true as const }
          : {}),
        ...(!MONTHLY.has(against.cause) &&
        against.next === "restart" &&
        waitsForStart(against.cause)
          ? { sendWaits: true as const }
          : {}),
        ...(against.cause === "no-githost" && newest?.place === "computer"
          ? {
              keptFailing: true as const,
              first:
                "Wake it. If this happens again, update githost-runner on that computer.",
            }
          : {}),
        ...(against.cause === "key-refused"
          ? { keyRefused: true as const }
          : {}),
        ...(against.cause === "sign-in-refused"
          ? { signInRefused: true as const }
          : {}),
      };
    // Woken for what waits, and asleep again without having read it: resting is what it would look like.
    const unread =
      !out && compact.state === "asleep" && newest?.id === compact.session
        ? newest.wokeUnread
        : null;
    if (unread !== null)
      return {
        state: "asleep",
        label: "Waiting",
        at: compact.since,
        live: true,
        by: null,
        why: WOKE_UNREAD,
        until: unread,
        session: compact.session,
        next: "wait",
        trying: true,
      };
    const closed =
      !out &&
      compact.state === "asleep" &&
      newest?.id === compact.session &&
      onMachine(newest.runner);
    return {
      state: out
        ? "exhausted"
        : // Stopping is a session ending (End session): between turns, from the person's side.
          compact.state === "asleep" ||
            compact.state === "stopping" ||
            restingAt !== null
          ? "done"
          : compact.state === "starting" || compact.state === "unheard"
            ? "running"
            : compact.state,
      label: out ? undefined : word,
      // Unheard, the time is when its messages stopped being taken, said with that.
      at: out
        ? (budget.exhaustedAt ?? compact.since)
        : restingAt !== null
          ? restingAt
          : compact.state === "unheard"
            ? null
            : // At work, since this turn began, where its plugin said: not since its session last came up.
              ((newest?.id === compact.session ? workingSince(newest) : null) ??
              compact.since),
      live: true,
      ...(compact.state === "unheard" && compact.since !== null && !out
        ? { unheard: compact.since }
        : {}),
      ...(compact.state === "starting" && !out
        ? { begins: true as const }
        : {}),
      by: null,
      why: out
        ? "Its budget is spent: it waits, its memory kept, until it's funded"
        : closed
          ? f.window == null
            ? CLOSED_THERE
            : // `why` ends without its period: whoever shows it adds that.
              windowWords(f.window.who, f.window).slice(0, -1)
          : null,
      session: compact.session,
      next: out ? "fund" : "none",
    };
  }
  if (newest === undefined)
    return {
      ...none,
      state: "none",
      label: f.unstarted === true ? NOT_STARTED : undefined,
      next: "none",
    };
  // How it ended, in a person's words (@githost/auth/ending); the runner's own text is the stream's.
  const e = Ending.endingOf({
    state: "ended",
    endedWhy: newest.endedWhy,
    wakeRefused: null,
    waitsUntil: null,
    wakeAgainAt: null,
    exhausted: false,
    by: newest.endedBy,
    place: newest.place,
    cause: newest.stopCause,
  });
  const never = neverBeganOf(newest);
  if (
    e === null ||
    e.cause === "stopped" ||
    e.cause === "renewed" ||
    e.cause === "retired" ||
    e.cause === "revoked" ||
    e.cause === "closed" ||
    e.cause === "called-off" ||
    e.cause === "codespace-deleted"
  )
    // Its session ended (End session, a renew): the agent isn't stopped, and starting it again goes
    // on from it. Stopped is a suspension's word alone, which the page says from the agent's halt.
    return {
      state: "none",
      label: calledOff(newest)
        ? CALLED_OFF
        : didntStart(newest)
          ? DIDNT_START
          : "Session ended",
      ...(calledOff(newest) ? { calledOff: true as const } : {}),
      at: newest.endedAt,
      live: false,
      by: e?.cause === "stopped" ? newest.endedBy : null,
      // It waited for its computer, and what it was asked for was over by then: whoever asked is owed which (githost/githost#1156).
      why: e?.cause === "called-off" ? `It ${e.why}` : null,
      session: newest.id,
      next: newest.deletedWith !== null ? "restart" : (e?.next ?? "restart"),
      ...(onMachine(newest.runner) ? { windowEnded: true as const } : {}),
      ...(newest.deletedWith === null ? {} : { went: newest.deletedWith }),
      ...(never === undefined ? {} : { neverBegan: never }),
    };
  return {
    state:
      e.cause === "budget"
        ? "exhausted"
        : e.cause === "stop-unconfirmed" || e.cause === "repo-deleted"
          ? "none"
          : "failed",
    label:
      e.cause === "budget"
        ? undefined
        : e.cause === "stop-unconfirmed" || e.cause === "repo-deleted"
          ? "Session ended"
          : "Failed",
    at: newest.endedAt,
    live: false,
    by: null,
    // What its computer said is what to put right: without it, starting it again fails the same way.
    why:
      e.cause === "start-failed" && e.detail !== null
        ? `${sentence(e.why)}: ${saidThere(e.detail, f.lastOn ?? null)}`
        : sentence(e.why),
    session: newest.id,
    next: e.next,
    ...(never === undefined ? {} : { neverBegan: never }),
    ...(e.cause === "key-refused" ? { keyRefused: true as const } : {}),
    ...(e.cause === "sign-in-refused" ? { signInRefused: true as const } : {}),
  };
}

/** Whether a session went with its codespace before a conversation began in it (githost#983). */
export const didntStart = (s: AgentSession): boolean =>
  s.deletedWith !== null && neverBeganOf(s) !== undefined;

/** Its last session is over and nothing else holds it, so the page says how it starts again: one that ran, or a start called off before it began. */
export const sessionOver = (st: AgentState): boolean =>
  st.label === "Session ended" || st.calledOff === true;

/** Whether a start was called off before it began: somebody ended it, or what it was asked for was over by then (githost#1156). */
export const calledOff = (s: AgentSession): boolean =>
  neverBeganOf(s) !== undefined &&
  (s.stopCause === "stopped" || s.stopCause === "called-off");

/**
 * What an ended session was asked, where no conversation ever began in it: as auth's everBegan tells one that ran, by
 * Claude's own id for it. One in a window on somebody's computer has none to tell by. As long as a session keeps, its
 * words may be cut (auth's Goal.briefOf), and are never offered as if they were whole.
 */
function neverBeganOf(s: AgentSession): AgentState["neverBegan"] {
  if (s.state !== "ended" || s.nativeId !== null || onMachine(s.runner))
    return undefined;
  const words = s.message?.trim() ?? "";
  return {
    asked:
      words === "" || (s.message?.length ?? 0) >= Session.MAX_MESSAGE
        ? null
        : { words, by: s.goalSetBy, at: s.goalSetAt ?? s.startedAt },
    ...(s.resumes === null ? {} : { goesOn: true as const }),
  };
}

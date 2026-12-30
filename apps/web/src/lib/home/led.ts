// The agents the viewer leads directly, as Home shows them, with no reads (./agents.ts reads): each with
// its newest words, the goal it was set, and why it isn't working where it has stopped.
import { nextOf, type Next } from "../account/after-answer.ts";
import {
  standingWords,
  type Standing as StandingName,
} from "@githost/lib/standing";
import type { MergeLeft } from "@githost/lib/merge-list";
import { Listing, Standing } from "@githost/repo/tenant";
import { waitsForPlace } from "@githost/lib/machine-state";
import { conditionOf } from "../account/condition.ts";
import { CAME } from "../came-of.ts";
import type { AgentSaid } from "./agents.ts";
import {
  heldAsk,
  isForRoom,
  isHeldStart,
  isQuestion,
  machineOf,
  type HeldAsk,
  type Spoke,
} from "../account/spoke-words.ts";
import {
  askShown,
  onOf,
  overOn,
  withoutMention,
  type AskedThere,
} from "../account/ask-words.ts";
import { statusWords } from "../status-html.ts";
import { dollars } from "../spend/spent.ts";
import { onlyPull, shownRefs } from "../account/shows-done.ts";
import {
  goalWords,
  onlyRef,
  type RefNow,
  type RefsNow,
  type StatusRef,
  refKey,
  statusRefs,
  type SaidStatus,
} from "../status-refs.ts";

/**
 * What Home shows of an agent's words: their first paragraph, whole, so a long status isn't cut
 * mid-thought. One that only leads into what follows ("Who has what:") is cut back to its last
 * sentence before that; with none, it stands as written. The rest is on the agent's page.
 */
export function leadWords(text: string): string {
  const first =
    text
      .trim()
      .split(/\n\s*\n/)[0]
      ?.trim() ?? "";
  if (!first.endsWith(":")) return first;
  const end = Math.max(
    first.lastIndexOf(". "),
    first.lastIndexOf("? "),
    first.lastIndexOf("! "),
  );
  return end < 0 ? first : first.slice(0, end + 1);
}

/** The agents Home shows of those the viewer leads: the rest are on the Agents page. */
export const LED_SHOWN = 6;

/** An issue or a pull request an agent opened; `repo` is its name where the viewer reads it. */
export interface Opened {
  readonly repoId: number;
  readonly repo: string | null;
  readonly number: number;
  readonly kind: "issue" | "pull";
  readonly title: string;
  readonly at: number;
  /** When it was closed or merged, where it has been. */
  readonly over?: { readonly at: number; readonly merged: boolean } | undefined;
}

/** A pull request an agent left open with nobody asked to look at it; `repo` is its name where the viewer reads it. */
export interface Unasked {
  readonly repoId: number;
  readonly repo: string | null;
  readonly number: number;
  readonly title: string;
  readonly since: number;
}

/** The pull request an agent merged itself since it was asked, or what it last pushed to a branch; `repo` is its name where the viewer reads it. */
export interface Pushed {
  readonly repoId: number;
  readonly repo: string | null;
  readonly on:
    | { readonly pull: number }
    | { readonly branch: string; readonly oid: string };
  readonly title: string | null;
  readonly at: number;
}

/** The goal an agent was set, in the words it was set in. */
export interface LedGoal {
  readonly sentence: string;
  /** It says it's done and nobody has answered, or somebody said it is. */
  readonly state: "open" | "says_done" | "done";
  /** What it gave as showing it's done, while it says so (account/shows-done.ts). */
  readonly shows: readonly Listing.Evidence[];
  /** The sentence is an issue's title, which may name the trouble and not the wish. */
  readonly titled?: true | undefined;
  /** That issue, which the viewer can read: the job's own page (githost#1087). Absent where the goal is only words. */
  readonly on?: StatusRef | undefined;
  /** The viewer never pressed Done: they merged this, which said so for them (githost#1038). */
  readonly merged?: Merged | undefined;
  /** Whoever merged it: the pull request that made it done, and when. Null where no merge did. */
  readonly doneBy: DoneBy | null;
  /** The viewer said last that it isn't done yet: when, and the pull request they asked for changes on, where that said it (githost#1098). */
  readonly notYet?: NotYet | undefined;
  /** The viewer set it: what they do on the pull request that shows it's done answers it (githost#1038). */
  readonly byYou?: true | undefined;
  /** When it was set. */
  readonly setAt: number;
  /** Its session was on something else when it was set, and hasn't read it. */
  readonly unread?: true | undefined;
  /** When it was last asked for: as it was set, or as somebody said that it isn't done yet. */
  readonly askedAt?: number | undefined;
  /**
   * It's still open, and what it is was closed or merged after it was asked for, with its agent stopped and nobody's word
   * since: most likely done, and nobody has said so (githost#1094).
   */
  readonly over?:
    | {
        readonly at: number;
        readonly isPull: boolean;
        readonly merged: boolean;
      }
    | undefined;
}

/** The viewer's own word that a goal isn't done yet. */
export interface NotYet {
  readonly at: number;
  /** Null where they pressed Not yet. */
  readonly on: (StatusRef & { readonly title: string | null }) | null;
  /** What they said is missing: its first line. */
  readonly reason: string;
  /** When the agent read that, null while it hasn't; undefined where nobody can say (githost#1142). */
  readonly read?: { readonly at: number | null } | undefined;
}

/** The merge that made a goal done. */
export interface DoneBy extends StatusRef {
  readonly at: number;
  /** The viewer set that goal, or merged it: what it leaves to do is theirs to hear (githost#1084). */
  readonly yours: boolean;
}

/** What a merge leaves the viewer to do, in the agent's words, as the merged card has it (@githost/lib/merge-list). */
export interface Left extends MergeLeft, StatusRef {
  /** The pull request's. */
  readonly title: string;
  /** When it was merged. */
  readonly at: number;
}

/** What the viewer merged that made an agent's goal done. */
export interface Merged {
  readonly repo: string;
  readonly number: number;
  /** Null where they can't read it now, or nothing could say. */
  readonly title: string | null;
  readonly at: number;
  /** They may still say Not yet. */
  readonly mayTakeBack: boolean;
}

/** That it's done, before "and waits for…": an issue called "Search is slow" is what it's done with, never its goal. */
export const saysDoneWords = ({
  sentence,
  titled,
  byYou,
}: Pick<LedGoal, "sentence" | "titled" | "byYou">): string =>
  byYou === true
    ? `says it's done with what you asked for: “${sentence}”`
    : titled === true
      ? `says it's done with “${sentence}”`
      : `says its goal is done: “${sentence}”`;

/** How one that isn't at work stands, and since when: its status is from before that, however fresh it reads (githost#157). */
export interface NotAtWork {
  readonly words: string;
  readonly since: number;
  /** `words` say something that happened then; otherwise it has gone on since. */
  readonly happened: boolean;
  /** `words` say that it waits for the reader. */
  readonly forReader: boolean;
  /** It has ended a turn, whose last words are on its page: not one that hasn't begun, for want of a place. */
  readonly ended: boolean;
  /** Its start was called off before it began: there's nothing it said, and nobody left anything undone (githost#1156). */
  readonly calledOff?: true | undefined;
  /** `words` say that it wrote to the reader, in one of these; null where it didn't. */
  readonly wrote: Standing.WroteIn | null;
  /** What it wrote to them there, on one line and cut to fit, and when: null where it didn't, or the words aren't here (githost#1129). */
  readonly itsWords:
    | (Pick<Listing.WroteYou, "at" | "on"> & { readonly text: string })
    | null;
  /** It wrote to them, and nothing but a word from them gets it going: it waits for no build or command of its own as well. */
  readonly untilThem?: true | undefined;
  /**
   * When it was last written to by whom it answers to, where it read that and stopped with its goal not done, so a word
   * is all that gets it going (githost#1067); `yours` where the viewer wrote. Null for any other.
   */
  readonly word: YourWord | null;
}

export interface YourWord {
  readonly at: number;
  readonly yours: boolean;
  /** What comes of it: it read that and stopped, and waits for nothing `but` another word; or it `read` that and stopped; or that's not known. */
  readonly then: "but" | "read" | null;
  /** The viewer's own words, on one line and cut to fit; null where they aren't here. */
  readonly words: string | null;
}

/**
 * How one rests that waited for the reader, once nothing in all that waits for them is its: they've done what it asked,
 * and it hasn't taken that in yet. The page says that nobody waits for them, so its row can't say it does (githost#981).
 */
export const onceDone = <T extends Pick<LedAgent, "rests">>(a: T): T =>
  a.rests?.forReader === true
    ? { ...a, rests: { ...a.rests, words: "Resting", forReader: false } }
    : a;

/**
 * Whether a review it asks the reader for, in what waits for them, says all its own row would. It rests on that, or it
 * has never said anything: its row would then say only that it opened the same pull request, while githost waits to
 * see that its turn is over (githost#981).
 */
export const saidAbove = (
  a: Pick<LedAgent, "rests" | "said" | "heardYou">,
): boolean =>
  a.rests?.forReader === true || (a.said === null && a.heardYou === null);

/** Those a row says nothing of beside its status: it's at work, or something else on the row has said it. */
const SAID_ELSEWHERE: ReadonlySet<StandingName> = new Set([
  "working",
  "starting",
  "stuck",
  "stopped",
  "revoked",
  "retired",
  "unavailable",
  // It may be at work with a token alone, where githost has no session of its to go by.
  "not-started",
]);

/** A start called off before it began. */
const offSince = (since: number): NotAtWork => ({
  words: CAME.calledOff.says,
  since,
  happened: true,
  forReader: false,
  ended: false,
  calledOff: true,
  wrote: null,
  itsWords: null,
  word: null,
});

/**
 * One whose start the reader called off at `at`, on this page a moment ago. The list githost keeps of their agents hears
 * of it some seconds later, and a page with nothing else to wait for isn't read again: "Waiting" stood there under the note
 * that it won't start (githost#1156). One given something since, or that has begun, is as the list has it.
 */
export const calledOffNow = <
  T extends Pick<
    LedAgent,
    "rests" | "goal" | "inTurn" | "working" | "ask" | "asksYou" | "stopped"
  >,
>(
  a: T,
  at: number | null,
): T =>
  at === null ||
  a.inTurn ||
  a.stopped !== null ||
  a.rests?.calledOff === true ||
  (a.goal !== null && a.goal.setAt > at)
    ? a
    : { ...a, rests: offSince(at), working: false, ask: null, asksYou: null };

/** Null for one at work, and where nothing says since when. */
function notAtWork(
  a: Listing.Listed,
  viewer: string | null,
  viewerId: number | null,
  now: number,
  team: LedAgent["team"],
): NotAtWork | null {
  if (
    a.asks === null &&
    a.stop === null &&
    a.machine !== null &&
    waitsForPlace(a.run.state, a.machine.state)
  )
    return {
      words: "Waiting for a place to run",
      since: a.machine.since,
      happened: false,
      forReader: false,
      ended: false,
      wrote: null,
      itsWords: null,
      word: null,
    };
  const stands = Standing.ofRow(a, now);
  if (SAID_ELSEWHERE.has(stands.is) || stands.since === null) return null;
  const wrote = Standing.wroteTo(a, viewerId, now);
  if (wrote !== null)
    return {
      words: "Wrote to you before it stopped",
      since: stands.since,
      happened: true,
      forReader: false,
      ended: true,
      wrote,
      itsWords: itsWordsOf(a, viewer),
      ...(Standing.restsOnThem(a, now) ? { untilThem: true as const } : {}),
      word: null,
    };
  if (stands.is === "didnt-start" && stands.cause === "called-off")
    return offSince(stands.since);
  const happened = stands.is === "goal-not-done" || stands.is === "ended";
  const forReader =
    stands.is === "waiting" && viewerId !== null && stands.who === viewerId;
  return {
    words:
      stands.is === "goal-not-done"
        ? team === "working"
          ? // The row goes on: "while agents it started work". "Left off" there was taken for abandoned (githost#1164).
            "Stopped for now"
          : // Whoever set the goal can tell whether it's done; to anybody else it's open (githost#1199).
            viewerId !== null && a.held?.setBy === viewerId
            ? "Waits for you to check: it stopped"
            : "Stopped with its goal open"
        : standingWords(stands, viewerId).label,
    since: stands.since,
    happened,
    forReader,
    ended: true,
    wrote: null,
    itsWords: null,
    // These answer to the viewer, so where they set its goal too, nobody else's word counts (listing-sql.ts wroteTo).
    word:
      (stands.is === "resting" || (stands.is === "waiting" && !forReader)) &&
      a.held?.answeredAt !== undefined
        ? {
            at: a.held.answeredAt,
            yours: a.held.setBy === viewerId,
            // What's sent reaches it before a turn can end, so one that ended after it had read it. One whose computer is off isn't `resting`.
            then:
              stands.since <= a.held.answeredAt
                ? null
                : stands.is === "resting" && a.run.rests !== undefined
                  ? "but"
                  : "read",
            words: yourWords(a),
          }
        : null,
  };
}

/** What the viewer wrote to it last, as they'd say it: without its own @name in front. */
function yourWords({
  youWrote,
  login,
}: Pick<Listing.Listed, "youWrote" | "login">): string | null {
  if (youWrote === undefined) return null;
  // The listing keeps its name without its owner's, which a comment has.
  const owner = /^\s*@([\w-]+\/)/.exec(youWrote.text)?.[1] ?? "";
  return oneLine(withoutMention(youWrote.text, owner + login), youWrote.cut);
}

/** What it wrote to the viewer before it stopped, without their own @name in front. */
function itsWordsOf(
  { wroteYou }: Pick<Listing.Listed, "wroteYou">,
  viewer: string | null,
): NotAtWork["itsWords"] {
  if (wroteYou === undefined) return null;
  const text = oneLine(
    viewer === null ? wroteYou.text : withoutMention(wroteYou.text, viewer),
    wroteYou.cut,
  );
  return text === null ? null : { text, at: wroteYou.at, on: wroteYou.on };
}

/** The start of what somebody wrote, on one line, saying where it was `cut`; null for no words. */
function oneLine(text: string, cut: boolean): string | null {
  if (text.trim() === "") return null;
  const words = askShown(statusWords(text));
  return cut && !/[.?!…]["”')]*$/.test(words) ? `${words}…` : words;
}

/** That it has read what the reader wrote to it, for a row whose words are from before that (githost#981). */
export interface HeardYou {
  readonly at: number;
  /** When it wrote back in a message; null where its turn has ended and only its page may have an answer. */
  readonly wroteAt: number | null;
}

/** How long a row goes on saying so, where the agent says nothing new: as long as the Agents list does. */
const HEARD_MS = 24 * 3_600_000;

/**
 * Null where the row has something newer from it to show: a status, a question, or that it wrote (`wrote`). And while
 * its turn goes on, unless it has written: the answer is still to come.
 */
function heardYouOf(
  a: Listing.Listed,
  wrote: boolean,
  viewerId: number | null,
  now: number,
): HeardYou | null {
  const h = a.heardYou;
  if (h === undefined || wrote || a.wroteBack !== null) return null;
  const newer = Math.max(
    a.status?.at ?? 0,
    a.asks !== null && a.asks.account === viewerId ? a.asks.at : 0,
  );
  if (now - h.at >= HEARD_MS || newer > h.at) return null;
  const { state, resting } = a.run;
  const over =
    state === "running"
      ? resting !== null && resting >= h.at
      : state === "asleep" || !Listing.isLiveRun(state);
  return h.wroteAt !== null || over ? h : null;
}

export interface LedAgent extends AgentSaid {
  /** It has read what the reader wrote, and may have answered; null where the row says something newer. */
  readonly heardYou: HeardYou | null;
  /** How it stands where it isn't at work; null where it is, or `stopped` says it. */
  readonly rests: NotAtWork | null;
  /** Whether any agent below it is at work: "unknown" past those Home's read looks at; null where none answers to it. */
  readonly team: "working" | "still" | "unknown" | null;
  /** What its status names that is done since (doneSince). */
  readonly since: readonly DoneSince[];
  /** Where it has said nothing: what it opened, which is what there is to see of it (githost/program#474). */
  readonly opened: Opened | null;
  /**
   * It has done what it could for now, and left this open with nobody asked to look at it: the viewer's to judge, since it
   * answers to them (githost#1113). Null for none.
   */
  readonly unasked: Unasked | null;
  /**
   * It says it's done and gave nothing that shows it, or the viewer sent it back: what it last pushed since it was asked,
   * whatever that was for (githost#1114, githost#1142). Null for none.
   */
  readonly pushed: Pushed | null;
  /** What a merge of its work still leaves the viewer to do; null for nothing, or nothing said (leftOf). */
  readonly left: Left | null;
  /** When it last spoke, or was made where it never has: the order they're shown in. */
  readonly saidAt: number;
  /** Null where it has none, or the viewer may not read it. */
  readonly goal: LedGoal | null;
  /** Since when it has said it can't go on without the viewer's answer (`send`'s asks); null where it hasn't. */
  readonly asksYou: number | null;
  /** Since when it has said its goal is done, where the viewer may answer Done or Not yet and hasn't: it waits for that too. */
  readonly saysDone: number | null;
  /** Its session is asleep. */
  readonly asleep: boolean;
  /**
   * githost has never started it, and it has shown nothing: no words, spend, work opened or answer to its goal. A goal by
   * itself doesn't say it began, as on its own page (githost#583). It may still be at work somewhere else, on a token of its
   * own, so nothing says it's idle.
   */
  readonly unstarted: boolean;
  /** Somebody started it, and it starts by itself once it has a way to use Claude, which it needs from a person (githost#1194). */
  readonly noWay: boolean;
  /**
   * What it waits on the viewer for, as the Agents list reads it (spoke-words heldAsk, asked-in): a start
   * held on their machine, or where it asked them. Or a start held on anyone else's, which is nobody's to
   * answer here (githost#763). Null otherwise.
   */
  readonly ask: Spoke["asks"];
  /** Whom it asked has written back, and it hasn't gone on yet, as the Agents list has it. */
  readonly wroteBack: Spoke["wroteBack"];
  /** The computer it's asleep on, where that's offline: by name to whoever is told it. */
  readonly offline: { readonly computer: string | null } | null;
  /** It runs on githost's own machine: its row has one only then. One since moved to somebody's computer still has it. */
  readonly onGithost: boolean;
  /** It's in a turn: what it asked on an issue or in a message can wait, since it goes on meanwhile (githost#157). */
  readonly inTurn: boolean;
  /** Its last session has ended, or it never had one: a Not yet wakes one that sleeps, and starts none (githost#1114). */
  readonly noSession?: true | undefined;
  /** Its session is live and not held: starting, at work, or between turns. */
  readonly working: boolean;
  /** It isn't working, and why: shown in place of its last words, which aren't current. */
  readonly stopped: {
    readonly why: string;
    /** Someone stopped it: a choice, and nothing gone wrong. */
    readonly chosen: boolean;
    readonly since: number | null;
    /** When githost starts it again by itself, as when its Claude usage is back; null where nothing says. */
    readonly until: number | null;
    /** What gets it going again, where that's the viewer's to do: its budget, or a start. Null where neither would, or it goes on by itself. */
    readonly act: "fund" | "start" | null;
    /** The budget it has spent, in micro-dollars, where that's what stopped it. */
    readonly budget: number | null;
    /** Somebody stopped it, and its session hasn't ended: its page offers a start once that has. */
    readonly ending?: true | undefined;
  } | null;
}

/**
 * As the viewer left it: a question they've answered, or put away on an issue, isn't theirs any more, whether or not
 * the agent has read that (githost#388). `asked`: what their Inbox holds where it asked.
 */
export function ledAsLeft(
  a: LedAgent,
  asked: readonly AskedThere[],
  self: number | null,
  /** When they answered what it last asked them in a message; null where they haven't, or it isn't known (githost#953). */
  inMessage: number | null = null,
): LedAgent {
  if (self === null || a.ask === null || a.asksYou === null) return a;
  const on = onOf(a.ask.repoId, a.ask.thing);
  const over =
    on !== null
      ? overOn(asked, on, a.ask.since, a.agentId)
      : a.ask.on === "message" && inMessage !== null
        ? { at: inMessage, answered: true }
        : null;
  return over === null
    ? a
    : {
        ...a,
        asksYou: null,
        ask: null,
        wroteBack: { id: self, at: over.at, answered: over.answered },
      };
}

/**
 * How long what the viewer did on a pull request is taken as heard by the agent's record. It takes seconds. Past this,
 * something didn't count it, and the agent is still waiting: asked again is better than never.
 */
export const TELLS_MS = 5 * 60_000;

/**
 * What the viewer did on the one pull request that shows its goal done is their answer (githost#1038), and the agent's
 * record hears so by way of two queues. The pull request itself says it at once, so nobody is asked what they've just
 * answered (githost#1098). The rule is auth's `answeredOn`: merged is Done, and changes asked for since it said so, Not yet.
 */
export function goalAnswered(
  a: LedAgent,
  links: RefsNow,
  self: number | null,
  origin: string,
  now = Date.now(),
): LedAgent {
  const { goal, saysDone } = a;
  if (goal === null || saysDone === null || self === null) return a;
  const pull = goal.byYou === true ? onlyPull(goal.shows, origin) : null;
  const is = pull === null ? null : links.get(refKey(pull));
  if (pull === null || is == null) return a;
  const fresh = (at: number | undefined): at is number =>
    at !== undefined && at > (goal.askedAt ?? 0) && now - at < TELLS_MS;
  if (is.mergedByYou === true && fresh(is.closedAt)) {
    const by = { ...pull, at: is.closedAt };
    return {
      ...a,
      saysDone: null,
      goal: {
        ...goal,
        state: "done",
        shows: [],
        doneBy: { ...by, yours: true },
        // Not yet is offered once its record has the Done it would take back.
        merged: { ...by, title: null, mayTakeBack: false },
      },
    };
  }
  const { changesByYou: at } = is;
  return fresh(at) && at > saysDone
    ? {
        ...a,
        saysDone: null,
        goal: {
          ...goal,
          state: "open",
          shows: [],
          askedAt: at,
          notYet: { at, on: { ...pull, title: null }, reason: "" },
        },
      }
    : a;
}

/**
 * What comes of what the viewer wrote back to it, or of their Not yet, until it's in a turn again; null where they haven't,
 * or closed its question. Its own record says so as well as their Inbox: that has it only until the agent's record does.
 */
export const answeredYet = (
  a: Pick<
    LedAgent,
    "wroteBack" | "stopped" | "inTurn" | "offline" | "goal" | "noSession"
  >,
  viewer: number | null,
  now: number,
): Next | null => {
  if (a.stopped !== null || a.inTurn) return null;
  const at =
    a.wroteBack === null
      ? a.noSession === true
        ? undefined
        : unreadNotYet(a)?.at
      : a.wroteBack.id !== viewer || a.wroteBack.answered === false
        ? undefined
        : a.wroteBack.at;
  return at === undefined ? null : nextOf(at, a.offline !== null, now);
};

/**
 * The viewer's own Not yet, until it has read that: they've written to it as much as whoever answered a question. Told only
 * that it "isn't working now", two readers of two didn't know whether their words had woken it (githost#1114).
 */
export const unreadNotYet = (a: Pick<LedAgent, "goal">): NotYet | null =>
  a.goal?.state === "open" && a.goal.notYet?.read?.at === null
    ? a.goal.notYet
    : null;

/** What it opened, by the name its repository has now; null where the viewer doesn't read that one. */
export function openedReadable(
  o: Opened | null,
  names: ReadonlyMap<number, string>,
  /** What the page's references are now: whether it's closed since (githost#1089). */
  links: RefsNow,
): (Opened & { readonly repo: string }) | null {
  const repo = o === null ? undefined : names.get(o.repoId);
  if (o === null || repo === undefined) return null;
  const now = links.get(refKey({ repo, number: o.number }));
  return now?.closedAt === undefined
    ? { ...o, repo }
    : {
        ...o,
        repo,
        over: { at: now.closedAt, merged: now.state === "merged" },
      };
}

/** What it left open, by the name its repository has now; null where the viewer doesn't read that one, or it's over or theirs to answer no more. */
export function unaskedReadable(
  u: Unasked | null,
  names: ReadonlyMap<number, string>,
  /** What the page's references are now: a merge or a review of the viewer's shows there first (githost#1098). */
  links: RefsNow,
): (Unasked & { readonly repo: string }) | null {
  const repo = u === null ? undefined : names.get(u.repoId);
  if (u === null || repo === undefined) return null;
  const now = links.get(refKey({ repo, number: u.number }));
  return now?.closedAt !== undefined || (now?.changesByYou ?? 0) > u.since
    ? null
    : { ...u, repo };
}

/** What a pull request that was handed over needs before it can be merged. */
export interface Mend {
  /** It conflicts with what was merged since, which its author mends; or it's only behind, which a press does. */
  readonly why: "conflicts" | "behind";
  /** Nobody approved it: the reader was asked to review it. */
  readonly asked?: true | undefined;
  /** Where it is and what it goes into; undefined where its repository didn't answer. */
  readonly at?: { readonly head: string; readonly base: string } | undefined;
  /** When the reader wrote there, if that changed nothing in an hour. */
  readonly wroteAt?: number | undefined;
}

/** An agent's approved pull request, as the reader's own account knows of it, or was told by an organization's (./theirs.ts). */
export type ToldToMerge = Listing.ToMerge & {
  /** In an organization's repository: whether the reader may merge there is that repository's to say. */
  readonly elsewhere?: true | undefined;
};

/** An agent's approved pull request, by the name its repository has now. */
export type ToMerge = ToldToMerge & {
  readonly repo: string;
  readonly mend?: Mend | undefined;
};

/** How long an author has to mend a conflict that the reader wrote to it about, before that waits for them again. */
const MENDS_MS = 60 * 60_000;

/** What's in the way of one that conflicts, or null where the reader has just written there and it's its author's again. */
function conflicting(
  since: number,
  of: RefNow["mergeOf"],
  now: number,
): Mend | null {
  const wrote = of?.wroteByYou ?? 0;
  if (wrote > since && now - wrote < MENDS_MS) return null;
  return {
    why: "conflicts",
    at: of,
    ...(wrote > since ? { wroteAt: wrote } : {}),
  };
}

/** One in an organization's repository that isn't the reader's to merge, now that its repository has answered. */
export const notTheirs = (
  p: { readonly elsewhere?: true | undefined },
  now: RefNow | undefined,
): boolean =>
  p.elsewhere === true && now !== undefined && now.mayMerge !== true;

/**
 * Those that can be merged now, as their repositories say, or that something small is in the way of (githost#1197): what
 * was merged first, most often by the reader. Where one didn't answer, or is working out whether it merges cleanly, what
 * the reader's account was last told stands.
 */
export function toMergeReadable(
  pulls: readonly ToldToMerge[],
  names: ReadonlyMap<number, string>,
  links: RefsNow,
  at: number,
): readonly ToMerge[] {
  return pulls.flatMap((p) => {
    const repo = names.get(p.repoId);
    if (repo === undefined) return [];
    const now = links.get(refKey({ repo, number: p.number }));
    if (now === null || (now !== undefined && now.state !== "open")) return [];
    if (notTheirs(p, now)) return [];
    const change = { ...p, title: now?.title ?? p.title, repo };
    const state = now?.mergeState;
    // Mended, or not yet known to be in its way: its account hears of either in a moment.
    if (
      p.conflicts !== undefined
        ? state !== undefined && state !== "dirty"
        : state === "dirty"
    )
      return [];
    if (p.conflicts !== undefined) {
      const mend = conflicting(p.since, now?.mergeOf, at);
      return mend === null
        ? []
        : [
            {
              ...change,
              mend: p.conflicts === "asked" ? { ...mend, asked: true } : mend,
            },
          ];
    }
    if (state === "behind")
      return [
        { ...change, mend: { why: "behind" as const, at: now?.mergeOf } },
      ];
    return state === undefined ||
      state === "clean" ||
      state === "unstable" ||
      state === "unknown"
      ? [change]
      : [];
  });
}

/** What it pushed, by the name its repository has now; null where the viewer doesn't read that one. */
export function pushedReadable(
  p: Pushed | null,
  names: ReadonlyMap<number, string>,
): (Pushed & { readonly repo: string }) | null {
  const repo = p === null ? undefined : names.get(p.repoId);
  return p === null || repo === undefined ? null : { ...p, repo };
}

/** Since when it has waited for the viewer: for their answer, or their Done or Not yet. Null where it doesn't, or was stopped. */
export const waitsSince = (
  a: Pick<LedAgent, "asksYou" | "saysDone" | "stopped">,
): number | null => (a.stopped !== null ? null : (a.asksYou ?? a.saysDone));

/** It wrote to the viewer and stopped there: nothing but a word from them gets it going (githost#1041). */
const wroteFirst = (a: Pick<LedAgent, "rests" | "stopped">): boolean =>
  a.stopped === null && a.rests !== null && a.rests.wrote !== null;

/**
 * The viewer wrote to it and may have an answer: what they're waiting to hear, before others at work (githost#981). Or it
 * rests on a word with its goal not done, and keeps its place until it goes on (githost#1067).
 */
const answered = (
  a: Pick<LedAgent, "heardYou" | "rests" | "stopped">,
): boolean =>
  a.stopped === null &&
  (a.heardYou !== null || (a.rests !== null && a.rests.word !== null));

/** Whether it asked the viewer something and goes on working, so no time is lost until they answer. */
export const goesOn = (
  a: Pick<LedAgent, "asksYou" | "inTurn" | "stopped">,
): boolean => a.stopped === null && a.asksYou !== null && a.inTurn;

/** What an agent waits on the viewer for, by how it stands. */
export interface Wait {
  readonly kind: "question" | "done" | "stopped";
  /** Since when; null where a stop doesn't say. */
  readonly since: number | null;
  /** What a line says of it, after its name. */
  readonly says: string;
  /** What the viewer does about it. */
  readonly act: "answer" | "session" | "fund" | "start" | "open";
  /** Where that is and its button's words: the machine its start waits for. Null where it's on the agent's page. */
  readonly at: HeldAsk["at"];
}

/**
 * What it asked, by what holds it: its own start, a question open in its session, or an answer. Never that it asked
 * something where it only waits for their computer (githost#388).
 */
function askedOf({
  ask,
  asleep,
}: Pick<LedAgent, "ask" | "asleep">): Pick<Wait, "says" | "act" | "at"> {
  const held = ask === null ? null : heldAsk({ asks: ask, asleep }, ask.id);
  if (held !== null)
    return {
      says: `is ${held.head.replace(/^W/, "w")}`,
      act: "open",
      at: held.at,
    };
  if (ask !== null && isQuestion(ask))
    return {
      says: "has a question open for you in its session",
      act: "session",
      at: null,
    };
  return {
    says:
      ask?.on === "message"
        ? "asked you something in a message"
        : "asked you something",
    act: "answer",
    at: null,
  };
}

/**
 * What an agent waits on the viewer for, or null where it doesn't. One somebody stopped was a choice, and one that
 * goes on by itself needs nobody.
 */
export function waitOf(
  a: Pick<
    LedAgent,
    "asksYou" | "saysDone" | "stopped" | "goal" | "ask" | "asleep"
  >,
): Wait | null {
  if (a.stopped !== null)
    return a.stopped.chosen || a.stopped.until !== null
      ? null
      : {
          kind: "stopped",
          since: a.stopped.since,
          says:
            a.stopped.budget === null
              ? `stopped: ${a.stopped.why}`
              : `used up its budget of ${dollars(a.stopped.budget)}`,
          act: a.stopped.act ?? "open",
          at: null,
        };
  const since = waitsSince(a);
  if (since === null) return null;
  if (a.asksYou !== null) return { kind: "question", since, ...askedOf(a) };
  return {
    kind: "done",
    since,
    says: a.goal === null ? "says it's done" : saysDoneWords(a.goal),
    act: "answer",
    at: null,
  };
}

/** What its session is on isn't one: its words name that issue already. */
function goalOf(
  { held: h, mayCall, run }: Listing.Listed,
  viewerId: number | null,
): LedGoal | null {
  const call = h?.state === "done" ? h.lastCall : null;
  const pull = call?.verdict === "done" ? call.pull : undefined;
  const last =
    h?.state === "says_done" || h?.state === "done" ? null : h?.lastCall;
  return h === null || h.state === "cleared"
    ? null
    : {
        sentence: h.sentence,
        setAt: h.setAt,
        ...(h.unreadIn !== undefined && h.unreadIn === run.session
          ? { unread: true as const }
          : {}),
        state: h.state === "says_done" || h.state === "done" ? h.state : "open",
        shows: h.state === "says_done" ? (h.claim?.evidence ?? []) : [],
        ...(h.setBy === viewerId ? { byYou: true as const } : {}),
        // One said before this goal was set was of another (githost#1142).
        ...(last?.verdict === "not_yet" &&
        last.by === viewerId &&
        last.at >= h.setAt
          ? {
              notYet: {
                at: last.at,
                on:
                  last.pull === undefined
                    ? null
                    : { ...last.pull, title: null },
                reason: last.reason.trim(),
                read: last.read,
              },
            }
          : {}),
        askedAt: Math.max(h.setAt, h.lastCall?.at ?? 0),
        doneBy:
          call === null || pull === undefined
            ? null
            : {
                ...pull,
                at: call.at,
                yours: h.setBy === viewerId || call.by === viewerId,
              },
        ...(call === null || pull === undefined || call.by !== viewerId
          ? {}
          : {
              merged: {
                ...pull,
                title: null,
                at: call.at,
                mayTakeBack: mayCall,
              },
            }),
      };
}

/** Whether its goal shows that it began: it has said so, stopped on it, or been answered. */
const beganOn = (h: Listing.HeldGoal | null): boolean =>
  h !== null &&
  ((h.state !== "working" && h.state !== "cleared") ||
    h.claim !== null ||
    h.lastCall !== null);

/** The issues and pull requests that their goals are, and that show one is done, for the page's one lookup of titles. */
export const goalRefs = (agents: readonly LedAgent[]): StatusRef[] =>
  agents.flatMap(({ goal }) =>
    goal === null
      ? []
      : [
          onlyRef(goal.sentence) ?? [],
          shownRefs(goal.shows),
          goal.doneBy === null
            ? []
            : { repo: goal.doneBy.repo, number: goal.doneBy.number },
          goal.notYet?.on ?? [],
        ].flat(),
  );

/** The issues and pull requests that their words name, whoever spoke last first: what has become of them since. */
export const saidRefs = (agents: readonly LedAgent[]): StatusRef[] =>
  agents
    .flatMap(({ said }) => said ?? [])
    .toSorted((a, b) => b.at - a.at)
    .flatMap((said) => statusRefs(said));

/** One its status names that has been merged or closed since it said so. */
export interface DoneSince extends StatusRef {
  readonly title: string;
  readonly isPull: boolean;
  readonly merged: boolean;
  readonly at: number;
}

const MOST_SINCE = 2;

/**
 * What its status names that was merged or closed after it said so, the newest first: "waiting for you to merge #2"
 * stays up long after its reader has (githost#157). An agent seldom says more once that's done.
 */
export const doneSince = (
  said: (SaidStatus & { readonly at: number }) | null,
  links: RefsNow,
): readonly DoneSince[] =>
  said === null
    ? []
    : statusRefs(said)
        .flatMap((r): DoneSince[] => {
          const now = links.get(refKey(r));
          return now == null ||
            now.closedAt === undefined ||
            now.closedAt <= said.at
            ? []
            : [
                {
                  repo: now.repo,
                  number: r.number,
                  title: now.title,
                  isPull: now.isPull,
                  merged: now.state === "merged",
                  at: now.closedAt,
                },
              ];
        })
        .toSorted((a, b) => b.at - a.at)
        .slice(0, MOST_SINCE);

/** How far back a merge may be and still have something said of what it leaves to do. */
export const LEFT_SHOWN_MS = Listing.KEEPS_FINISHED_MS;

/** How long the page's first line says so too: Friday evening's is still there on Monday morning. */
export const LEFT_SAID_MS = 3 * 24 * 3_600_000;

/**
 * What a merge of its work still leaves the viewer to do, by its description as it reads now, so a box ticked anywhere
 * counts at once: the merge that made its goal done, or else one its status names that the viewer made themselves.
 */
export function leftOf(
  a: Pick<LedAgent, "goal" | "said">,
  links: RefsNow,
): Left | null {
  const doneBy = a.goal?.doneBy ?? null;
  const refs = [
    ...(doneBy === null ? [] : [{ ref: doneBy, yours: doneBy.yours }]),
    ...(a.said === null
      ? []
      : statusRefs(a.said).map((ref) => ({ ref, yours: false }))),
  ];
  for (const { ref, yours } of refs) {
    const now = links.get(refKey(ref));
    if (
      now?.left !== undefined &&
      now.closedAt !== undefined &&
      (yours || now.mergedByYou === true)
    )
      return {
        ...now.left,
        repo: now.repo,
        number: ref.number,
        title: now.title,
        at: now.closedAt,
      };
  }
  return null;
}

/**
 * It rests on the viewer's word with its goal not done, and so does all it leads: "go ahead" to a lead whose agents are
 * then at work leaves nothing with whoever wrote it, and where Home can't tell whether they are, it doesn't say so.
 */
export const onYourWord = (
  a: Pick<LedAgent, "rests" | "stopped" | "team" | "goal">,
): boolean =>
  a.stopped === null &&
  a.rests?.word?.yours === true &&
  a.goal?.over === undefined &&
  a.team !== "working" &&
  a.team !== "unknown";

/**
 * It wrote to the viewer and rests until they write to it, and so does all it leads. It never said that it can't go on, so it isn't
 * among what waits for them; but further down, a new reader took it for a report of how its turn ended (githost#1129).
 */
export const wroteAndRests = (
  a: Pick<LedAgent, "rests" | "stopped" | "team">,
): boolean =>
  wroteFirst(a) &&
  a.rests?.untilThem === true &&
  a.team !== "working" &&
  a.team !== "unknown";

/**
 * What's still between it and the viewer, with nobody held up: it rests on their word (onYourWord) or wrote to them and
 * rests (wroteAndRests), or a merge left them something to do. Those rows have a place of their own, before what's finished (githost#1067, githost#1084).
 */
export const stillWithYou = (
  a: Pick<LedAgent, "rests" | "stopped" | "team" | "left" | "goal">,
): boolean => a.left !== null || onYourWord(a) || wroteAndRests(a);

/** Its status is from before the merge that finished its goal, or closed what its goal is: whatever it waited for then has happened (githost#1084). */
export const saidBeforeDone = (a: Pick<LedAgent, "goal" | "said">): boolean => {
  const at = a.goal?.doneBy?.at ?? a.goal?.over?.at;
  return a.said !== null && at !== undefined && a.said.at <= at;
};

/**
 * What it last said, or opened, is from before it was asked for what its row says it's on: "Say which boat took the most in
 * August", and under it "They took 1,240 euros in July", reads as the answer (githost#1130). Not where it has written to
 * the reader since, or its goal is done.
 */
export const quietSinceAsked = (
  a: Pick<LedAgent, "goal" | "said" | "opened" | "rests" | "heardYou">,
): boolean => {
  if (a.goal === null || a.goal.state !== "open") return false;
  const last = a.said ?? a.opened;
  return (
    last !== null &&
    last.at < a.goal.setAt &&
    (a.rests === null || a.rests.wrote === null) &&
    (a.heardYou === null || a.heardYou.wroteAt === null)
  );
};

/** The viewer's own Not yet, while nothing the agent said is newer: how the row says that they've answered (githost#1098). */
export const saidNotYet = (
  a: Pick<LedAgent, "goal" | "said">,
): NotYet | null => {
  const word = a.goal?.notYet;
  return word === undefined || (a.said !== null && a.said.at > word.at)
    ? null
    : word;
};

/** The viewer said "not yet", and it hasn't said since that it's done (githost#1142). */
export const wasSentBack = (a: Pick<LedAgent, "goal">): boolean =>
  a.goal?.state === "open" && a.goal.notYet !== undefined;

/** What it has pushed or merged since the viewer sent it back; null for nothing, or where they didn't. */
export const pushedSinceBack = (
  a: Pick<LedAgent, "goal" | "pushed">,
): Pushed | null =>
  wasSentBack(a) &&
  a.pushed !== null &&
  a.pushed.at > (a.goal?.notYet?.at ?? Infinity)
    ? a.pushed
    : null;

/**
 * Why one that has stopped doesn't go on, nor read anything, and what gets it going, null while it's still finishing: its
 * page offers no start until then. Null where it goes on by itself.
 */
export const goesOnOnce = (
  s: NonNullable<LedAgent["stopped"]>,
): { readonly not: string; readonly act: string | null } | null =>
  s.until !== null
    ? null
    : s.act === "fund"
      ? { not: "until it has more budget", act: "Give it more" }
      : s.chosen || s.act === "start"
        ? {
            not: "while it's stopped",
            act: s.ending === true ? null : "Start it again",
          }
        : { not: "until somebody takes it over", act: "Take it over" };

/** It has said nothing, and what it opened is the pull request whose merge its row says finished its goal: once is enough. */
export const openedIsDone = (
  a: Pick<LedAgent, "goal" | "said" | "opened">,
): boolean =>
  a.said === null &&
  a.goal !== null &&
  a.goal.doneBy !== null &&
  a.opened?.repo === a.goal.doneBy.repo &&
  a.opened.number === a.goal.doneBy.number;

/**
 * The rows, with those a merge left the viewer something to do before those at work, and after those that wait for a word
 * from them. `finished` are only there for that: ones that had left the list, or never made it.
 */
export function withLeft(
  agents: readonly LedAgent[],
  finished: readonly LedAgent[],
): readonly LedAgent[] {
  const rank = (a: LedAgent): number =>
    waitsSince(a) !== null
      ? 0
      : wroteFirst(a)
        ? 1
        : answered(a)
          ? 2
          : a.left !== null
            ? 3
            : 4;
  // Stable: within a rank they keep their order.
  return [...agents, ...finished.filter((a) => a.left !== null)].toSorted(
    (a, b) => rank(a) - rank(b),
  );
}

/** With its goal in words, and what was merged for it, by the titles that lookup found. */
export function goalNamed(a: LedAgent, links: RefsNow): LedAgent {
  if (a.goal === null) return a;
  const { merged, notYet } = a.goal;
  const titleOf = (r: StatusRef): string | null =>
    links.get(refKey(r))?.title ?? null;
  const goal: LedGoal = {
    ...a.goal,
    ...(merged === undefined
      ? {}
      : { merged: { ...merged, title: titleOf(merged) } }),
    ...(notYet === undefined || notYet.on === null
      ? {}
      : {
          notYet: {
            ...notYet,
            on: { ...notYet.on, title: titleOf(notYet.on) },
          },
        }),
  };
  const sentence = goalWords(goal.sentence, links);
  const on = onlyRef(goal.sentence);
  const over = overNow(a, on === null ? null : links.get(refKey(on)));
  return {
    ...a,
    goal:
      on === null || sentence === goal.sentence
        ? goal
        : {
            ...goal,
            sentence,
            titled: true,
            on,
            ...(over === null ? {} : { over }),
          },
  };
}

/** LedGoal's `over`, by what its goal is now. */
function overNow(
  a: LedAgent,
  now: RefNow | null | undefined,
): LedGoal["over"] | null {
  const at = now?.closedAt;
  return now == null ||
    at === undefined ||
    now.state === "open" ||
    a.goal?.state !== "open" ||
    a.rests === null ||
    a.rests.wrote !== null ||
    a.rests.forReader ||
    a.asksYou !== null ||
    a.team === "working" ||
    at <= (a.goal.askedAt ?? 0) ||
    at <= (a.rests.word?.at ?? 0)
    ? null
    : { at, isPull: now.isPull, merged: now.state === "merged" };
}

function stoppedOf(
  a: Listing.Listed,
  viewer: string | null,
): LedAgent["stopped"] {
  const c = conditionOf(a, viewer);
  const until = a.stop === null ? (a.incident?.until ?? null) : null;
  // Waiting for its computer, it goes on by itself: nothing here is anybody's to do (githost#944).
  return c.why === null || c.state === "unheard" || c.state === "away"
    ? null
    : {
        why: c.why,
        chosen: c.chosen,
        since: c.since,
        until,
        act:
          c.state === "exhausted"
            ? "fund"
            : a.creatorLeft || a.stop !== null || until !== null
              ? null
              : "start",
        budget: c.state === "exhausted" ? (a.spend?.budget ?? null) : null,
        ...(c.chosen && a.run.state !== "none" && a.run.state !== "ended"
          ? { ending: true as const }
          : {}),
      };
}

/** A computer that's been offline a day or more, with agents asleep on it that have something of the reader's to do. */
export interface AwayComputer {
  /** Null where the reader isn't told it: the computer is somebody else's (githost#994). */
  readonly name: string | null;
  /** Whose it is, by account id, where that's known. */
  readonly of: number | null;
  readonly since: number;
  /** By id, the first of them. */
  readonly agents: readonly number[];
}

/**
 * By computer, the longest gone first: its agents all wait for the one thing (githost#944). Without those that wait for
 * the reader's answer or have stopped: the page says so of each, and they don't go on once the computer is back.
 */
export function awayOf(
  away: readonly Listing.Away[],
  held: ReadonlySet<number>,
): AwayComputer[] {
  // Two people's computers without their names are still two. One person's are said as one, which is all that's told.
  const by = new Map<string, readonly [Listing.Away, ...Listing.Away[]]>();
  for (const a of away.filter((x) => !held.has(x.accountId))) {
    const key = JSON.stringify([a.account, a.computer]);
    const on = by.get(key);
    by.set(key, on === undefined ? [a] : [...on, a]);
  }
  return [...by.values()]
    .map((on) => ({
      name: on[0].computer,
      of: on[0].account,
      since: Math.min(...on.map((a) => a.since)),
      agents: on.map((a) => a.accountId),
    }))
    .toSorted((a, b) => a.since - b.since);
}

const teamOf = (t: Listing.Team | undefined): LedAgent["team"] =>
  t === undefined
    ? null
    : t.working === null
      ? "unknown"
      : t.working
        ? "working"
        : "still";

/** What several teams come to: one at work settles it. */
const teamOfAll = (teams: readonly LedAgent["team"][]): LedAgent["team"] =>
  (["working", "unknown", "still"] as const).find((t) => teams.includes(t)) ??
  null;

/**
 * How many of `agents` work and how many don't, of those that don't wait for the viewer, and when one last stopped.
 * Undefined where one can't be told: it may be at work with a token alone.
 */
export function movingOf(
  agents: readonly LedAgent[],
  quietTeam: LedAgent["team"] = null,
):
  | {
      readonly working: number;
      readonly not: number;
      readonly last: number | null;
      /** The one, where it's one. */
      readonly only: LedAgent | null;
      /** Of those that don't work, and those left out for being still (`quietTeam`), whether any agent below them does, as LedAgent's `team`. */
      readonly team: LedAgent["team"];
    }
  | undefined {
  let working = 0;
  const stopped: (number | null)[] = [];
  const counted = agents.filter((x) => waitsSince(x) === null);
  for (const a of counted)
    if (a.stopped !== null) stopped.push(a.stopped.since);
    // One called off before it began isn't at work, and it's no agent that stopped then (githost#1156).
    else if (a.rests !== null)
      stopped.push(a.rests.calledOff === true ? null : a.rests.since);
    else if (a.working) working++;
    else return undefined;
  const known = stopped.flatMap((at) => at ?? []);
  return {
    working,
    not: stopped.length,
    last: known.length === 0 ? null : Math.max(...known),
    team: teamOfAll([
      quietTeam,
      ...counted.flatMap((a) => (a.rests === null ? [] : a.team)),
    ]),
    only: counted.length === 1 ? (counted[0] ?? null) : null,
  };
}

/** The agents that answer to the viewer directly. */
export interface Led {
  readonly agents: readonly LedAgent[];
  readonly more: boolean;
  /** Stopped or done and still a day or more: counted, not shown (the Agents page has them). */
  readonly quiet: number;
  readonly quietIds: readonly number[];
  /** Whether any agent below one of those is at work, as LedAgent's `team`. */
  readonly quietTeam: LedAgent["team"];
  /** Every agent they lead is in one or the other. */
  readonly whole: boolean;
  readonly away: readonly AwayComputer[];
  /** Those not in `agents` whose goal a merge made done in the last week, the latest first: shown where it left something to do. */
  readonly finished: readonly LedAgent[];
  /** Those not in `agents` that the viewer said "not yet" to, still not done, the latest first: another agent leads them, or they've been still a while (githost#1142). */
  readonly sentBack: readonly LedAgent[];
  /**
   * Those in none of the others that the viewer asked for something that isn't done yet, the newest first: another agent
   * leads them, or they're past the `shown` across all owners, where one dropped out as others stopped (githost#1130). One
   * that last asked the viewer something is among them, for whoever knows what they've answered since to say.
   */
  readonly asked: readonly LedAgent[];
  /** An owner may have more of those than it answers. */
  readonly askedMore: boolean;
  /** What each of those looked at was asked for, `agents` or not, by the agent's id (githost#1124), and whether the viewer asked. */
  readonly askedFor: ReadonlyMap<
    number,
    Pick<LedGoal, "sentence" | "byYou"> & Partial<Pick<LedGoal, "setAt">>
  >;
}

/** Each owner's, as one list: whoever spoke last first, at most `shown`, and whether there are more. */
export function ledOf(
  pages: readonly Listing.Led[],
  viewer: string | null,
  viewerId: number | null = null,
  shown = LED_SHOWN,
  now = Date.now(),
): Led {
  const opened = new Map(
    pages.flatMap((p) =>
      p.opened.map(({ accountId, ...o }) => [accountId, o] as const),
    ),
  );
  const unasked = new Map(
    pages.flatMap((p) =>
      (p.unasked ?? []).map(({ accountId, ...u }) => [accountId, u] as const),
    ),
  );
  const pushed = new Map(
    pages.flatMap((p) =>
      (p.pushed ?? []).map(({ accountId, ...o }) => [accountId, o] as const),
    ),
  );
  const teams = new Map(
    pages.flatMap((p) => p.teams.map((t) => [t.accountId, t] as const)),
  );
  const quietIds = pages.flatMap((p) => p.quietIds);
  const agentOf = (a: Listing.Led["agents"][number]): LedAgent => {
    const st = a.status;
    const o = opened.get(a.accountId);
    const u = unasked.get(a.accountId);
    const push = pushed.get(a.accountId);
    const team = teamOf(teams.get(a.accountId));
    const rests = notAtWork(a, viewer, viewerId, now, team);
    return {
      heardYou: heardYouOf(a, rests?.wrote != null, viewerId, now),
      opened: o === undefined ? null : { ...o, repo: null },
      agentId: a.accountId,
      said:
        st === null || st.text === ""
          ? null
          : { text: st.text, at: st.at, issue: st.issue },
      saidAt: a.saidAt,
      goal: goalOf(a, viewerId),
      asksYou:
        viewerId !== null && a.asks?.account === viewerId && !isForRoom(a.asks)
          ? a.asks.at
          : null,
      saysDone:
        a.held?.state === "says_done" && a.mayCall
          ? (a.held.claim?.at ?? a.held.setAt)
          : null,
      ask:
        a.asks !== null && (a.asks.account === viewerId || isHeldStart(a.asks))
          ? {
              id: a.asks.account,
              since: a.asks.at,
              on: a.asks.on,
              repoId: a.asks.repoId,
              thing: a.asks.thing,
              machine: machineOf(a.asks),
              ...(a.asks.lasts === true ? { lasts: true } : {}),
              ...(a.asks.words === undefined ? {} : { words: a.asks.words }),
            }
          : null,
      wroteBack:
        a.wroteBack === null
          ? null
          : { id: a.wroteBack.account, at: a.wroteBack.at },
      offline: a.offline === null ? null : { computer: a.offline.computer },
      onGithost: a.machine !== null,
      stopped: stoppedOf(a, viewer),
      rests,
      since: [],
      unasked: u === undefined ? null : { ...u, repo: null },
      pushed: push === undefined ? null : { ...push, repo: null },
      left: null,
      team,
      working:
        Listing.isLiveRun(a.run.state) &&
        (a.asks === null || !(isHeldStart(a.asks) || isQuestion(a.asks))),
      // One with a question open in its session has stopped in the middle, until that's answered.
      inTurn:
        a.run.state === "running" &&
        a.run.resting === null &&
        (a.asks === null || !isQuestion(a.asks)),
      ...(a.run.state === "none" || a.run.state === "ended"
        ? { noSession: true as const }
        : {}),
      asleep: a.run.state === "asleep",
      noWay: a.trying?.cause === "no-way-to-run",
      unstarted:
        a.run.state === "none" &&
        a.run.last === null &&
        st === null &&
        o === undefined &&
        !a.statusWithheld &&
        !a.unavailable &&
        !a.creatorLeft &&
        a.goal === null &&
        !beganOn(a.held) &&
        a.stop === null &&
        (a.spend?.spent ?? 0) === 0,
    };
  };
  const all = pages
    .flatMap((p) => p.agents)
    .map(agentOf)
    // Those waiting for the viewer's answer first, the longest waiting first: that's what needs them. After those that
    // have stopped for it, those that asked and go on. Then those that wrote to the viewer and stopped (githost#1041), those that
    // may have answered what the viewer wrote (githost#981), then
    // those at work, then the rest: agents here seldom say what they're on, so when they last spoke alone
    // would put one stopped days ago before those working now (githost#157).
    .sort((a, b) =>
      waitsSince(a) !== null || waitsSince(b) !== null
        ? waitsSince(a) !== null &&
          waitsSince(b) !== null &&
          goesOn(a) !== goesOn(b)
          ? Number(goesOn(a)) - Number(goesOn(b))
          : (waitsSince(a) ?? Infinity) - (waitsSince(b) ?? Infinity)
        : wroteFirst(a) !== wroteFirst(b)
          ? Number(wroteFirst(b)) - Number(wroteFirst(a))
          : answered(a) !== answered(b)
            ? Number(answered(b)) - Number(answered(a))
            : a.working !== b.working
              ? Number(b.working) - Number(a.working)
              : a.saidAt === b.saidAt
                ? b.agentId - a.agentId
                : b.saidAt - a.saidAt,
    );
  // One with something to look at takes no place from the others (githost#1113).
  const others = all.filter((a) => a.unasked === null);
  const places = new Set(others.slice(0, shown));
  // Each owner leaves out of `asked` what it answers in `agents`, so one past those has a row nowhere else.
  const past = others
    .slice(shown)
    .filter((a) => a.goal?.byYou === true && a.goal.state !== "done");
  return {
    agents: all.filter((a) => a.unasked !== null || places.has(a)),
    more: others.length > shown || pages.some((p) => p.more),
    quiet: pages.reduce((n, p) => n + p.quiet, 0),
    quietIds,
    quietTeam: teamOfAll(quietIds.map((id) => teamOf(teams.get(id)))),
    whole: others.length <= shown && pages.every((p) => p.whole),
    finished: pages
      .flatMap((p) => p.finished)
      .map(agentOf)
      .toSorted(
        (a, b) => (b.goal?.doneBy?.at ?? 0) - (a.goal?.doneBy?.at ?? 0),
      ),
    sentBack: pages
      .flatMap((p) => p.sentBack ?? [])
      .map(agentOf)
      .concat(past.filter(wasSentBack))
      .toSorted(
        (a, b) => (b.goal?.notYet?.at ?? 0) - (a.goal?.notYet?.at ?? 0),
      ),
    asked: pages
      .flatMap((p) => p.asked ?? [])
      .map(agentOf)
      .concat(past.filter((a) => !wasSentBack(a)))
      .toSorted((a, b) => (b.goal?.setAt ?? 0) - (a.goal?.setAt ?? 0)),
    askedMore: pages.some((p) => (p.asked?.length ?? 0) >= Listing.MAX_LED),
    askedFor: new Map<
      number,
      Pick<LedGoal, "sentence" | "byYou"> & Partial<Pick<LedGoal, "setAt">>
    >([
      ...pages.flatMap((p) =>
        (p.askedFor ?? []).map(
          (a) =>
            [
              a.accountId,
              {
                sentence: a.sentence,
                ...(a.youSetAt === undefined
                  ? {}
                  : { byYou: true as const, setAt: a.youSetAt }),
              },
            ] as const,
        ),
      ),
      ...all.flatMap((a) =>
        a.goal === null || a.goal.sentence === ""
          ? []
          : [[a.agentId, a.goal] as const],
      ),
    ]),
    away: awayOf(
      pages.flatMap((p) => p.away),
      new Set(
        all
          .filter((a) => a.stopped !== null || waitsSince(a) !== null)
          .map((a) => a.agentId),
      ),
    ),
  };
}

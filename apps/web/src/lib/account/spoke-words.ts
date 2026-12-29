// What /agents says of an agent beside its own words: why it isn't working, and which other agent
// has said something about that. Pure, over a page's rows (./spoke.ts reads them).
import { statusWords } from "../status-html.ts";
import { computerNamedPath, whoDid } from "../format.ts";
import { CANNOT_START } from "@githost/lib/cannot-start";
import { asksNobody, heldOnWords } from "@githost/lib/held-words";

/** The issue or pull request a status is indexed by. */
export interface SpokeIssue {
  readonly repo: string;
  readonly number: number;
}

/** An agent, and the newest thing it said. */
export interface Spoke {
  readonly id: number;
  /** owner/name. */
  readonly login: string;
  /** Its newest status; null where it hasn't said anything, or the viewer may not read it. */
  readonly said: {
    readonly text: string;
    readonly at: number;
    readonly issue: SpokeIssue | null;
  } | null;
  /** The viewer may not read its newest status here. */
  readonly withheld: boolean;
  /** Withheld only because it names another owner's repository, which its own page asks about and may show. */
  readonly elsewhere: boolean;
  /** Null where that isn't recorded, as for a retired agent. */
  readonly madeAt: number | null;
  /** Who made it, by login: an agent has an owner in its. Null where that's unknown. */
  readonly creator: string | null;
  /** Its session is live and not held: starting, or in a turn. */
  readonly working: boolean;
  /** Of those working, one that hasn't begun yet. */
  readonly starting: boolean;
  /** It waits for a place among its owner's agents running at once, and starts by itself. */
  readonly waiting: boolean;
  /** It's between turns, its session up or asleep: something sent to it brings it back. */
  readonly asleep: boolean;
  /**
   * Whom it said it can't go on without (`send`'s or `comment`'s asks), by account id, since when, and on
   * what (`message`, `mention`…, with a mention's repository by id and `issue/12`); null for nobody, or not told.
   */
  readonly asks: {
    readonly id: number;
    readonly since: number;
    readonly on: string | null;
    readonly repoId: number | null;
    readonly thing: string | null;
    /**
     * For a start held on their codespace or computer, or their organization's computer (on "codespace" or
     * "computer", `thing` its reason), which machine: its name, for the link, and the name it shows. Null
     * otherwise, and where the viewer isn't told which.
     */
    readonly machine: {
      readonly name: string;
      readonly displayName: string;
    } | null;
    /** That start waits for the computer however long it takes; undefined where it ends by itself after a while. */
    readonly lasts?: true | undefined;
    /** How what the viewer asked for begins, in their own words, while that start waits; undefined for anyone else's. */
    readonly words?: string | undefined;
  } | null;
  /**
   * Whom it asked has written back, by account id, and it hasn't gone on yet: `asks` is null then. Nothing says
   * it's the answer. Null where nobody has, or not told. `answered` false: they put the question away instead, as the
   * reader's own Inbox has it.
   */
  readonly wroteBack: {
    readonly id: number;
    readonly at: number;
    readonly answered?: boolean | undefined;
  } | null;
  /** It runs on githost's own machine: its row has one only then. Undefined where that isn't known. */
  readonly onGithost?: boolean | undefined;
  readonly retired: boolean;
  /**
   * The Claude Code window it's asleep in, which githost can't open (githost#981): its computer's name, where that's the
   * viewer's own. Undefined where it isn't in one, or that isn't known.
   */
  readonly window?: { readonly computer: string | null } | undefined;
  /**
   * What kept githost from waking it, and when githost tries again by itself (githost#981): it's asleep, and isn't
   * resting. Undefined where that isn't so, or isn't known.
   */
  readonly trying?:
    | { readonly cause: string; readonly until: number | null }
    | undefined;
  readonly trouble: Trouble | null;
  /** The goal it was set, while it has one; null with none, or where its statuses are withheld. */
  readonly goal: HeldGoal | null;
  /** The viewer's own conversation with it; null where the page didn't ask. */
  readonly withMe: WithMe | null;
}

/** A message as a row has it: `cut` where there's more on the agent's page. */
export interface RowMessage {
  readonly text: string;
  readonly cut: boolean;
  readonly at: number;
}

/** What the viewer last said to an agent, and what it said to them next. */
export interface WithMe {
  /** Everyone above it now, by login, nearest first; null where that isn't known. */
  readonly readers: readonly string[] | null;
  /** `heardAt`: null while it waits, and for one something other than a session took in. */
  readonly last: (RowMessage & { readonly heardAt: number | null }) | null;
  /** The first message it sent the viewer after that. Nothing says it's an answer. */
  readonly next: RowMessage | null;
  /** Where it waits for the viewer, the newest message it sent them: what it asked, by its id. */
  readonly asked: (RowMessage & { readonly id: string }) | null;
}

/**
 * Whether it waits for the viewer with something they can answer: what it asked in a message, or a
 * comment it asked them in. A list says "Waiting for you" only then, so it never sits beside nothing.
 */
export function asksYou(a: Spoke, selfId: number | null): boolean {
  if (a.asks === null || selfId === null || a.asks.id !== selfId) return false;
  if (isForRoom(a.asks)) return false;
  const inMessage = a.asks.on === null || a.asks.on === "message";
  // A list that doesn't read the viewer's conversations (`withMe` null) still says that it asked.
  return !inMessage || a.withMe === null || a.withMe.asked !== null;
}

/**
 * Whether what it asked the viewer in a message has just been answered from this page, by a message sent at `sentAt`:
 * the list hears of the answer a moment after it's sent, and until then the row would ask them again (githost#388).
 */
export const justAnswered = (
  { asks }: Pick<Spoke, "asks">,
  selfId: number | null,
  sentAt: number,
): boolean =>
  asks !== null &&
  asks.id === selfId &&
  asks.since <= sentAt &&
  (asks.on === null || asks.on === "message");

/**
 * A goal as it stands once `viewer`'s own Done or Not yet, sent at `at` from this page, is counted: the list hears of the
 * answer a moment after it's sent, and until then the row would ask them again (githost#1142). Their reason isn't known
 * here, so it's empty. A goal the agent said is done, or stopped with, again since then waits for them anew.
 */
export const goalAnsweredNow = (
  goal: HeldGoal,
  verdict: "done" | "not_yet",
  viewer: string,
  at: number,
): HeldGoal => {
  const since =
    goal.state === "says_done"
      ? goal.claimedAt
      : goal.state === "idle"
        ? goal.idleSince
        : null;
  return since === null || since > at
    ? goal
    : {
        ...goal,
        state: verdict === "done" ? "done" : "working",
        claimedAt: null,
        idleSince: null,
        teamWorks: null,
        shows: [],
        lastCall: { verdict, by: viewer, at, reason: "", pull: null },
      };
};

/**
 * Whether a goal said to be met waits for `viewer`'s Done or Not yet: they set it, or its agent answers to them
 * directly. One that an agent above it set is that agent's to answer, as on Home (githost#157): anyone above may still
 * answer it where it's shown, and if that agent can't, that agent itself needs them. `creator` is whom it answers to.
 */
export const goalWaitsOn = (
  goal: Pick<HeldGoal, "state" | "mayCall" | "setBy">,
  creator: string | null,
  viewer: string | null,
): boolean =>
  viewer !== null &&
  goal.state === "says_done" &&
  goal.mayCall &&
  [goal.setBy, creator].some(
    (who) => who?.toLowerCase() === viewer.toLowerCase(),
  );

/**
 * At rest after saying its goal is met, which waits for `viewer`: a list's row marks it as theirs, like one that asked
 * them something (githost#1152). One still at work is said to be working, as one that asked and goes on is.
 */
export const restsForAnswer = (
  a: Pick<Spoke, "working" | "retired" | "goal" | "creator">,
  viewer: string | null,
): boolean =>
  !a.working &&
  !a.retired &&
  a.goal !== null &&
  goalWaitsOn(a.goal, a.creator, viewer);

/**
 * An agent that needs whoever answers for it: something stopped it, it isn't getting what's sent, it waits for the
 * viewer's answer, or for their word on a goal it says is met (goalWaitsOn). As on Home (home/led.ts waitOf), one somebody
 * stopped was a choice, and one that goes on by itself needs nobody.
 */
export function needsYou(
  a: Spoke,
  selfId: number | null,
  viewer: string | null,
): boolean {
  if (a.retired) return false;
  const t = a.trouble;
  if (t !== null && t.kind !== "away")
    return t.kind === "unheard" || (t.kind === "fault" && t.until === null);
  return (
    asksYou(a, selfId) ||
    heldForYou(a, viewer) ||
    (a.goal !== null && goalWaitsOn(a.goal, a.creator, viewer))
  );
}

/**
 * Whether its start is held on its organization's computer, for a reason somebody has to put right, and it answers to
 * `viewer` directly: they can turn that computer on or start it elsewhere, and nobody else is named (githost#157). Its
 * machine is told to someone other than whom it asks only where it's the organization's.
 */
const heldForYou = (
  { asks, creator }: Pick<Spoke, "asks" | "creator">,
  viewer: string | null,
): boolean =>
  asks !== null &&
  viewer !== null &&
  creator?.toLowerCase() === viewer.toLowerCase() &&
  isHeldStart(asks) &&
  asks.machine !== null &&
  !isForRoom(asks);

/** Whether what it waits for is its machine, and no answer: a start held on a codespace or computer. */
export const isHeldStart = (asks: { readonly on: string | null }): boolean =>
  asks.on === "codespace" || asks.on === "computer";

/** Whether that's for room, or for a codespace's setup to end, which nobody is asked to do anything about. */
export const isForRoom = (asks: {
  readonly on: string | null;
  readonly thing: string | null;
}): boolean => isHeldStart(asks) && asksNobody(asks.thing);

/** Whether it waits on a question Claude Code has open in its session, answered there and nowhere else (githost#760). */
export const isQuestion = (asks: { readonly on: string | null }): boolean =>
  asks.on === "session";

/** Whether its session fell asleep on that question, and it can still be answered on its page (githost#1004). */
export const isLate = (asks: {
  readonly on: string | null;
  readonly thing: string | null;
}): boolean => isQuestion(asks) && asks.thing === "late";

/** That one, to whoever may answer it. */
export const LATE_LINE =
  "It asked you a question, and stopped waiting before you answered. Your answer wakes it.";

/** Such a question as a list says it to whoever may answer; `asleep`: nobody did in time, and a message brings it back. */
export const questionLine = (
  asleep: boolean,
  asks: Parameters<typeof isLate>[0],
): string =>
  isLate(asks)
    ? LATE_LINE
    : asleep
      ? "It asked you a question in its session, nobody answered, and it stopped waiting. Write to it and it goes on."
      : "It has a question open for you in its session, and waits until you answer.";

/** The machine a listing row's held start names, as a `Spoke` has it. */
export const machineOf = (x: {
  readonly machine: string | null;
  readonly machineName: string | null;
}): NonNullable<Spoke["asks"]>["machine"] =>
  x.machine === null
    ? null
    : { name: x.machine, displayName: x.machineName ?? x.machine };

/** Why a start is held (auth's MachineAsk). */
const HELD_FOR = [
  "runner",
  "sign-in",
  "limit",
  "setup",
  "offline",
  "stopped",
  "full",
  "access-ended",
  "locked",
  ...CANNOT_START,
] as const;

/** A held start as a list says it: `at` is where the viewer goes to move it, by the words of its button; null where it isn't theirs to. */
export interface HeldAsk {
  readonly head: string;
  readonly line: string;
  readonly at: { readonly href: string; readonly label: string } | null;
  /** The start waits however long that takes, so whoever may end it is offered to call it off (githost/githost#1156). */
  readonly lasts: boolean;
  /** How what the viewer asked it for begins, in their own words, where they did. */
  readonly asked?: string | undefined;
}

/**
 * A start held on a codespace or computer, in the words every page says it with (settings-pages' heldWords
 * heads): the viewer's own, with where to go to move it; their organization's computer, named and nobody's in
 * particular (githost#763); or somebody else's machine, unnamed, whose person `person` names where the page
 * knows them. Null for any other ask. `asleep`: its wake is what's held.
 */
export function heldAsk(
  { asks, asleep }: Pick<Spoke, "asks" | "asleep">,
  selfId: number | null,
  person: string | null = null,
): HeldAsk | null {
  if (asks === null || !isHeldStart(asks)) return null;
  const mine = selfId !== null && asks.id === selfId;
  const { on, thing } = asks;
  const reason = HELD_FOR.find((r) => r === thing);
  // Told no machine, or no reason for one: only that it waits on them.
  const name = reason === undefined ? null : asks.machine?.displayName;
  const words = heldOnWords({
    on: on === "computer" ? on : "codespace",
    reason: reason ?? "offline",
    name: name ?? null,
    person,
    mine,
    asleep,
    lasts: asks.lasts,
  });
  return {
    head: words.head,
    line: words.line,
    lasts: asks.lasts === true,
    ...(asks.words === undefined ? {} : { asked: asks.words }),
    at:
      mine &&
      asks.machine !== null &&
      reason !== undefined &&
      !asksNobody(reason)
        ? reason === "limit"
          ? // The codespace can't start, so opening it moves nothing.
            { href: "/settings/billing", label: "See the limit" }
          : {
              href:
                asks.on === "codespace"
                  ? `/codespaces/${encodeURIComponent(asks.machine.name)}`
                  : computerNamedPath(asks.machine.displayName),
              label: `Open ${asks.machine.displayName}`,
            }
        : null,
  };
}

/**
 * Whether it waits on the viewer, and since when: what it asked them (asksYou), a start they can get going (heldForYou), or a goal it says is met
 * that waits for their Done or Not yet (goalWaitsOn), as its page's header says Waiting for you
 * (githost#681). Null: it doesn't.
 */
export function waitsOnYou(
  a: Spoke,
  selfId: number | null,
  viewer: string | null,
): number | null {
  if (a.retired) return null;
  if (asksYou(a, selfId) || heldForYou(a, viewer)) return a.asks?.since ?? 0;
  const g = a.goal;
  return g !== null && goalWaitsOn(g, a.creator, viewer)
    ? (g.claimedAt ?? g.setAt)
    : null;
}

/**
 * What writing to an agent does while the Claude Code window it works in isn't heard from: its words wait there. githost
 * can't tell a closed window from one that's cut off, so neither is said (githost#167). `computer` is its name where
 * it's the reader's own; `owner`, whose it is otherwise, where that's known.
 */
export function windowWords(
  who: string,
  on: { readonly computer: string | null; readonly owner?: string | null },
): string {
  if (on.computer !== null)
    return `githost can't hear from Claude Code on ${on.computer}. Open it there: what you write to ${who} waits until then.`;
  const whose =
    on.owner === undefined || on.owner === null
      ? "somebody else's"
      : `${on.owner}'s`;
  return `githost can't hear from Claude Code on ${whose} computer. What you write to ${who} waits until it's open there.`;
}

/** Since when it has been stopped with its goal not done, waiting for a word from whoever it answers to (githost#834); null: it isn't. */
export const idleSince = (a: Spoke): number | null =>
  a.retired || a.trouble !== null || a.working
    ? null
    : (a.goal?.idleSince ?? null);

/** The same where that word is the viewer's first of all: they set the goal, and no agent under it is at work, which it may only be waiting for (githost#1130). */
export const idleForYou = (a: Spoke, viewer: string | null): number | null =>
  viewer !== null &&
  a.goal?.teamWorks !== true &&
  a.goal?.setBy.toLowerCase() === viewer.toLowerCase()
    ? idleSince(a)
    : null;

/**
 * Whether it stopped with a goal open that `viewer` set and may answer, and no agent under it is known to be at work: it may
 * have done all of it and said so in its own words, so Done and Not yet are theirs to press (githost#1199).
 */
export const openForYou = (
  goal: Pick<
    HeldGoal,
    "state" | "mayCall" | "setBy" | "idleSince" | "teamWorks"
  >,
  viewer: string | null,
): boolean =>
  viewer !== null &&
  goal.state === "idle" &&
  goal.idleSince !== null &&
  goal.teamWorks !== true &&
  goal.mayCall &&
  goal.setBy.toLowerCase() === viewer.toLowerCase();

/** How long the viewer's words stay under a line once the agent has said something since. */
const STAYS_MS = 24 * 3_600_000;

/**
 * Whether the viewer's last words to it are shown under its line: until it has heard them and said
 * something since, and for a day after it heard them, so the two are seen side by side however often
 * it speaks.
 */
export function wordsStay(a: Spoke, now: number): boolean {
  const last = a.withMe?.last ?? null;
  if (last === null) return false;
  const heard = last.heardAt ?? a.withMe?.next?.at ?? null;
  return (
    heard === null ||
    now - heard < STAYS_MS ||
    a.said === null ||
    a.said.at <= heard
  );
}

/** Whether the page can't yet say it heard them: no word of hearing, and nothing from it since. */
export const unheardYet = (w: WithMe): boolean =>
  w.last !== null && w.last.heardAt === null && w.next === null;

/** When it reads what's written to it now, a sentence. */
export function whenRead(a: Spoke, viewer: string | null): string {
  // Retiring is for good: nothing starts it again to read it.
  if (a.retired) return "It was retired before it read this.";
  const t = a.trouble;
  if (t?.kind === "chosen")
    return `Stopped by ${whoDid(t.by, viewer)}. It reads this when it's started again.`;
  if (t?.kind === "unavailable")
    return "It isn't available now, so this waits.";
  if (t?.kind === "unheard")
    return "Messages aren't getting through to it now, so this waits.";
  if (t?.kind === "away")
    return `It reads this when ${t.computer ?? "its computer"} is back.`;
  if (t?.kind === "fault") {
    if (t.cause === "budget" || t.cause === "budget-spent")
      return "It's out of budget. It reads this once it's funded.";
    if (t.cause === "machine-lost" && t.asleep)
      return "Its computer is offline. It reads this once that's back, or when it starts somewhere else.";
    return t.until !== null
      ? "It's stopped for now. It reads this when it goes on."
      : "It's stopped. It reads this when it's started again.";
  }
  if (a.asks !== null && isHeldStart(a.asks))
    return "It's waiting to start. It reads this once it has.";
  if (a.asks !== null && isQuestion(a.asks) && !a.asleep)
    return "It's waiting for an answer in its session. It reads this after that.";
  if (a.starting) return "It's starting. It reads this once it has.";
  if (a.working) return "It reads this after the step it's on.";
  if (a.waiting)
    return "It's waiting for a place to run in. It reads this once it starts.";
  if (a.window !== undefined)
    return `It reads this once Claude Code is open and connected on ${a.window.computer ?? "somebody else's computer"}.`;
  if (a.trying !== undefined)
    return "It reads this once githost has started it.";
  // A list doesn't ask each agent's computer whether it's on, so it says what would keep it asleep (githost#926).
  if (a.asleep)
    return a.asks !== null
      ? "It's waiting for an answer. This wakes it, unless its computer is off."
      : "It's resting. This wakes it, unless its computer is off.";
  return "It isn't running. It reads this when it next starts.";
}

/** An agent's goal as a list has it: never its brief, which is its chain's (GET …/goal). */
export interface HeldGoal {
  /** `says_done`: the agent says it's met, and nobody has answered yet. `done`: somebody said so. */
  readonly state: "working" | "says_done" | "idle" | "done";
  readonly sentence: string;
  /** Who set it, by login. */
  readonly setBy: string;
  readonly setAt: number;
  /** Which setting of it this is: an answer names it, and is refused once it's set anew. Null where not yet known. */
  readonly version: number | null;
  /** When the agent said it's done; null where it hasn't. */
  readonly claimedAt: number | null;
  /** What it gave then to show it; empty where it gave nothing, or hasn't said so. */
  readonly shows: readonly { readonly ref: string }[];
  /** Since when it has been stopped with this goal not done, and nobody it answers to has written to it; null where it isn't. */
  readonly idleSince: number | null;
  /** While it's idle, whether any agent under it is at work; null where it isn't idle, or that isn't known. */
  readonly teamWorks: boolean | null;
  /** The last answer anyone gave it. */
  readonly lastCall: {
    readonly verdict: "done" | "not_yet";
    readonly by: string;
    readonly at: number;
    readonly reason: string;
    /** Nobody pressed Done or Not yet: they merged this, or asked for changes on it (githost#1038). */
    readonly pull: {
      readonly repository: string;
      readonly number: number;
    } | null;
  } | null;
  /** The viewer may answer it: they stand over whoever set it. */
  readonly mayCall: boolean;
}

/** Why an agent isn't working, where that isn't simply that it finished. */
export type Trouble =
  | {
      /** Nobody chose it. */
      readonly kind: "fault";
      readonly cause: string;
      readonly since: number | null;
      /** When githost starts it again by itself; null when it won't. */
      readonly until: number | null;
      /** Its session is kept, so what it lacked brings it back; ended, someone starts it again. */
      readonly asleep: boolean;
    }
  | {
      readonly kind: "chosen";
      readonly by: string;
      readonly why: string | null;
      readonly since: number | null;
      /** The agent, or person, it was stopped with (githost#428); null for a stop of its own. */
      readonly top: string | null;
    }
  /** Something holds it, and the viewer isn't told what: whoever answers for it is. */
  | { readonly kind: "unavailable" }
  /** It waits for its computer, which is offline, and goes on by itself once that's back (githost#944). */
  | {
      readonly kind: "away";
      /** Its name; null where that isn't the viewer's to read (githost#994). */
      readonly computer: string | null;
      readonly since: number | null;
    }
  /** It runs, and nothing sent to it is reaching it. */
  | { readonly kind: "unheard"; readonly since: number | null };

/**
 * When it last spoke, or was made where it never has: the day a page puts it under. Null where the
 * viewer may not read what it said, or nobody recorded either.
 */
export const spokeAt = (s: Spoke): number | null =>
  s.withheld ? null : (s.said?.at ?? s.madeAt);

/** A page's rows under the days they last spoke, in its order; those without one last, under none. */
export function byDay(
  rows: readonly Spoke[],
  dayName: (at: number) => string,
): readonly {
  readonly name: string | null;
  readonly rows: readonly Spoke[];
}[] {
  const days: { name: string | null; rows: Spoke[] }[] = [];
  const undated: Spoke[] = [];
  for (const r of rows) {
    const at = spokeAt(r);
    if (at === null) {
      undated.push(r);
      continue;
    }
    const name = dayName(at);
    const last = days.at(-1);
    if (last?.name === name) last.rows.push(r);
    else days.push({ name, rows: [r] });
  }
  return undated.length === 0 ? days : [...days, { name: null, rows: undated }];
}

/** The one act beside a stop: fund it, wake it, renew it (`start-fresh`), start it, or nothing while githost does it by itself. */
export const actOf = (cause: string, until: number | null) =>
  until !== null
    ? ("wait" as const)
    : cause === "budget"
      ? ("fund" as const)
      : // Up or asleep, it goes on where it was (githost#915).
        cause === "turn-refused"
        ? ("wake" as const)
        : cause === "no-plugin"
          ? ("start-fresh" as const)
          : ("start" as const);

/** What another agent said about a stopped one, and when. */
export interface Mention {
  readonly login: string;
  readonly at: number;
  readonly words: string;
}

const escaped = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/** The sentence of `text` around `at`, on its own line. */
function sentenceAt(text: string, at: number): string {
  const from = Math.max(
    text.lastIndexOf("\n", at - 1) + 1,
    ...[". ", "! ", "? "].map((e) => {
      const i = text.lastIndexOf(e, at - 1);
      return i === -1 ? 0 : i + 2;
    }),
  );
  const end = /[.!?](?=\s|$)|\n|$/g;
  end.lastIndex = at;
  const m = end.exec(text)!;
  return text.slice(from, m.index + m[0].length).trim();
}

/**
 * The newest thing another agent said about `of` after `since`, among the page's rows. An agent is
 * named by its login, by `@name`, or by its bare name where that can't be an ordinary word (it has a
 * hyphen or a digit in it).
 */
export function mentionOf(
  rows: readonly Spoke[],
  of: Spoke,
  since: number,
): Mention | null {
  const name = of.login.slice(of.login.indexOf("/") + 1);
  const owner = of.login.slice(0, of.login.indexOf("/"));
  const bare = /[-\d]/.test(name) ? "@?" : "@";
  const named = new RegExp(
    `(?<![\\w./-])(?:@?${escaped(of.login)}|${bare}${escaped(name)})(?![\\w/-]|\\.\\w)`,
    "i",
  );
  let best: Mention | null = null;
  for (const r of rows) {
    if (r.id === of.id || r.said === null || r.said.at < since) continue;
    if (r.login.slice(0, r.login.indexOf("/")) !== owner) continue;
    if (best !== null && best.at >= r.said.at) continue;
    if (!named.test(r.said.text)) continue;
    const words = statusWords(r.said.text);
    const m = named.exec(words);
    if (m === null) continue;
    best = {
      login: r.login,
      at: r.said.at,
      words: sentenceAt(words, m.index).replace(/\u00a0·$/, ""),
    };
  }
  return best;
}

/** The rows with each status's issue only where its repository is in `reads` (lower-cased names). */
export function withIssuesRead(
  rows: readonly Spoke[],
  reads: ReadonlySet<string>,
): readonly Spoke[] {
  return rows.map((r) =>
    r.said === null ||
    r.said.issue === null ||
    reads.has(r.said.issue.repo.toLowerCase())
      ? r
      : { ...r, said: { ...r.said, issue: null } },
  );
}

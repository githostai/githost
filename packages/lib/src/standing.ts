// How an agent is and what it needs, worked out together and only here (githost/githost#981): Home, the lists, an
// agent's page, its sessions, a codespace's row and MCP each show this answer. A place may show less of it, and never
// another answer.
//
// It's worked out from facts each time it's shown, and never kept: "goes on at 3:10" stops being true at 3:10 with
// nobody telling anyone. Two readers make the facts, one from the agent's own account and one from the row its owner's
// home keeps. Neither has them all, so a fact a reader doesn't have is `undefined`, not known. It's never null, which
// says there is none: a page that only knew a session was up said "Running" of an agent that had finished its turn.
import { type Cause, causeRow } from "./causes.ts";

/**
 * How an agent is:
 * - `working`: in a turn. It may have asked somebody something and gone on, which `need` says.
 * - `starting`: its session is on its way up, or waits for a place.
 * - `asking`: it can't go on until somebody answers.
 * - `says-done`: it says its goal is done, and waits for a Done or Not yet.
 * - `goal-not-done`: its turn ended with its goal not done, nothing is in its way, and nobody it answers to has
 *   written since. A word to it is all it takes. One that will go on by itself is `waiting`.
 * - `waiting`: between turns, for what `waits` names: something it started, somebody's review, a time it set.
 * - `goes-on`: something holds it, and it goes on by itself, at `until` where that's known.
 * - `stuck`: it can't go on until somebody puts right what `cause` names.
 * - `unheard`: its session is up and takes nothing that's sent to it. It may still be at work.
 * - `resting`: between turns, with nothing left to do.
 * - `ended`: its last session ended and none has begun since.
 * - `didnt-start`: its last session went with its codespace before it began there (githost#983), or somebody called its
 *   start off, which `cause` says: `called-off` (githost#1156).
 * - `not-started`: it has never had a session.
 * - `stopped`: somebody pressed Stop. The word is that button's alone.
 * - `unavailable`: something keeps it from running, and the reader isn't told what.
 */
const STANDINGS = [
  "working",
  "starting",
  "asking",
  "says-done",
  "goal-not-done",
  "waiting",
  "goes-on",
  "stuck",
  "unheard",
  "resting",
  "ended",
  "didnt-start",
  "not-started",
  "stopped",
  "revoked",
  "retired",
  "unavailable",
] as const;
type Standing = (typeof STANDINGS)[number];

/** What it needs of somebody: the lists search by this (repo's needs.ts keeps it on the row). */
type StandingNeed = "stuck" | "asks" | "idle" | "waits" | "unheard";

/**
 * An account as the reader knows it, by its id or by its login: one of the two throughout, `W` below, so that an id
 * compared with a login doesn't compile.
 */
type Who = number | string;

/** Since when something somebody chose stands; null where the reader isn't told. */
interface StandingSince {
  readonly at: number | null;
}

/** What holds it, from the causes table. */
interface StandingHold {
  /** Null for one this release doesn't know, which somebody then has to look at. */
  readonly cause: Cause | null;
  readonly since: number | null;
  /** When it goes on by itself; null where nothing says. */
  readonly until: number | null;
  /** It ends as something comes back that nobody has to put right, as a computer that's offline does: never late. */
  readonly passes?: true | undefined;
}

/** What it asked, and of whom. */
interface StandingAsk<W extends Who = Who> {
  /** Null where the reader isn't told whom. */
  readonly who: W | null;
  readonly since: number;
  /** It can't be in a turn while this stands, as a question open in its session: whatever its turn says, it waits. */
  readonly holds: boolean;
  /** It asks nobody: its start is held for room on its machine, or a setup, and that ends by itself (held-words.ts saysToAll). */
  readonly endsByItself: boolean;
}

interface StandingGoal<W extends Who = Who> {
  readonly state: "working" | "says_done" | "idle" | "done" | "cleared";
  /** Whose word it waits for. */
  readonly setBy: W;
  /** Since when its state has been that; null where the reader isn't told. */
  readonly since: number | null;
}

/** What an agent between turns waits for, as its last turn's end said. Nothing of it is a guess. */
interface StandingWaits<W extends Who = Who> {
  /** Since when: its turn's end, or when the one command it left running began. */
  readonly since: number | null;
  /** What it started that still runs. Whether that ever ends isn't known: a server is a command too. */
  readonly started: {
    readonly count: number;
    /** Null where they're of several kinds, or it didn't say. */
    readonly kind: "command" | "helper" | "watch" | null;
  } | null;
  /** What it didn't start and waits for: `review`, `check`, `merge`, `message` and the like. */
  readonly on: readonly string[];
  /** The time it set to look again; null for none. */
  readonly until: number | null;
  /** Whose review or answer that is, where the reader is told of one account. */
  readonly who?: W | null | undefined;
}

/** Everything how it stands rests on. `undefined` is not known to this reader; null is none. */
interface StandingFacts<W extends Who = Who> {
  readonly retired: StandingSince | null;
  readonly revoked: StandingSince | null;
  /** Something keeps it from running, and that's all the reader is told. */
  readonly unavailable: boolean;
  /** A stop somebody pressed that still stands. */
  readonly stopped: StandingSince | null;
  readonly hold: StandingHold | null;
  /** Undefined where the reader isn't told whether it asked anybody. */
  readonly ask: StandingAsk<W> | null | undefined;
  readonly goal: StandingGoal<W> | null | undefined;
  readonly session: {
    /**
     * `none`: it had one, and none is live. `unbegun`: the same, and that one went before a conversation began in it.
     * `never`: it hasn't had one.
     */
    readonly state:
      | "starting"
      | "running"
      | "asleep"
      | "stopping"
      | "none"
      | "unbegun"
      | "never";
    readonly since: number | null;
    /** Of an `unbegun` one: somebody ended it before it began, or what it was asked for was over by then. */
    readonly calledOff?: boolean | undefined;
  };
  /** Whether a running session is in a turn, and since when it's been so: null where only that it is is known. */
  readonly turn:
    | { readonly in: boolean; readonly since: number | null }
    | undefined;
  /** Since when nothing has taken what's sent to it. */
  readonly unheardSince: number | null | undefined;
  /** Somebody it answers to has written to it since its goal went idle: the word it needed. */
  readonly writtenSince: boolean | undefined;
  /** What it waits for between turns; null for nothing. */
  readonly waits: StandingWaits<W> | null | undefined;
  /** Whether any agent below it is at work, and needs nobody meanwhile. */
  readonly teamWorks: boolean | undefined;
  /** It was given its goal while at something else, and hasn't read it. */
  readonly unread: boolean | undefined;
}

interface Stands<W extends Who = Who> {
  readonly is: Standing;
  /** Since when, where that's known. */
  readonly since: number | null;
  readonly need: StandingNeed | null;
  /** Whose word it waits for, where it's one account's. */
  readonly who: W | null;
  readonly cause: Cause | null;
  /** When it goes on by itself. */
  readonly until: number | null;
  /** What a `waiting` one waits for; null for any other, and where only that it waits is known. */
  readonly waits: StandingWaits<W> | null;
  /**
   * Of one whose own turn is over with its goal open (`goal-not-done`, `ended`): whether agents below it are at work. Its
   * goal is in hand then, and it needs nobody: said to have left off, it was taken for abandoned (githost#1164). Null for any
   * other, and where that isn't known.
   */
  readonly teamWorks: boolean | null;
  /** It's at work on something else, and hasn't read the goal it was given since (githost#1130). */
  readonly unread: boolean;
}

/** How it stands by itself, before what its team does and what it has read are added. */
type Alone<W extends Who = Who> = Omit<Stands<W>, "teamWorks" | "unread">;

const NOTHING = {
  need: null,
  who: null,
  cause: null,
  until: null,
  waits: null,
} as const;

/**
 * How long past its `until` a hold still counts as going on by itself. After that whatever was to come hasn't, and
 * nobody has to tell anybody for it to read as stuck.
 */
const LATE_MS = 5 * 60_000;

/**
 * Something in its way: whether it goes on by itself is the cause's to say. One that would be its maker's to put right
 * goes on by itself too while githost has said when: it tries again then, or moves the agent to another computer.
 */
function heldBy(
  { cause, since, until, passes }: StandingHold,
  now: number,
): Alone<never> {
  const row = cause === null ? null : causeRow(cause);
  // A usage limit that doesn't say when it lifts goes on by itself as far as anybody knows: not at all.
  const byItself =
    row !== null &&
    (passes === true ||
      ((until === null || now < until + LATE_MS) &&
        (row.move === "nobody"
          ? cause !== "limit" || until !== null
          : row.move === "maker" && row.next !== "fund" && until !== null)));
  return {
    is: byItself ? "goes-on" : "stuck",
    since,
    need: byItself ? "waits" : "stuck",
    who: null,
    cause,
    until,
    waits: null,
  };
}

/** What it waits for where its session is now: what it started went with its machine once that slept. */
function waitsNow<W extends Who>({
  waits,
  session,
}: Pick<StandingFacts<W>, "waits" | "session">): StandingWaits<W> | null {
  if (waits === null || waits === undefined) return null;
  const started = session.state === "running" ? waits.started : null;
  return started === null && waits.on.length === 0 && waits.until === null
    ? null
    : { ...waits, started };
}

/** Whether something will wake it that nobody has to do: a time it set, or what it started coming to an end. */
const goesOnByItself = (waits: StandingWaits<Who> | null): boolean =>
  waits !== null && (waits.until !== null || waits.started !== null);

/** Whether its session is one that such a thing would wake. */
const goesOnFrom = (state: StandingFacts["session"]["state"]): boolean =>
  state === "running" || state === "asleep";

/** How an agent is at `now`, and what it needs. */
function standsOf<W extends Who>(f: StandingFacts<W>, now: number): Stands<W> {
  const s = aloneOf(f, now);
  const teamWorks =
    s.is === "goal-not-done" || s.is === "ended" ? (f.teamWorks ?? null) : null;
  return {
    ...s,
    need: s.need === "idle" && teamWorks === true ? null : s.need,
    teamWorks,
    unread: s.is === "working" && f.unread === true,
  };
}

function aloneOf<W extends Who>(f: StandingFacts<W>, now: number): Alone<W> {
  const { session, turn } = f;
  const ask = f.ask ?? null;
  const goal = f.goal ?? null;
  const asksSomebody =
    ask !== null ? !ask.endsByItself : goal?.state === "says_done";
  // What somebody chose comes first, and asks nothing of anyone.
  if (f.retired !== null)
    return { ...NOTHING, is: "retired", since: f.retired.at };
  if (f.revoked !== null)
    return { ...NOTHING, is: "revoked", since: f.revoked.at };
  if (f.unavailable) return { ...NOTHING, is: "unavailable", since: null };
  if (f.stopped !== null)
    return { ...NOTHING, is: "stopped", since: f.stopped.at };
  // So did whoever ended its session, closed its window or had it start fresh: nothing holds it.
  if (
    f.hold !== null &&
    !(f.hold.cause !== null && causeRow(f.hold.cause).asked)
  ) {
    const held = heldBy(f.hold, now);
    // Whoever it asked can answer while it waits, and that's theirs to do now. What stops it for good comes first.
    if (held.is === "stuck" || !asksSomebody) return held;
  }

  const inTurn = session.state === "running" && turn?.in === true;
  if (ask !== null) {
    const { since } = ask;
    if (ask.endsByItself)
      return { ...NOTHING, is: "goes-on", since, need: "waits" };
    const asks = { ...NOTHING, need: "asks", who: ask.who } as const;
    return inTurn && !ask.holds
      ? { ...asks, is: "working", since: turn.since }
      : { ...asks, is: "asking", since };
  }
  if (goal !== null && goal.state === "says_done") {
    const asks = { ...NOTHING, need: "asks", who: goal.setBy } as const;
    return inTurn
      ? { ...asks, is: "working", since: turn.since }
      : { ...asks, is: "says-done", since: goal.since };
  }
  // Before its goal: a word to it wouldn't arrive.
  if (
    session.state === "running" &&
    f.unheardSince !== null &&
    f.unheardSince !== undefined
  )
    return {
      ...NOTHING,
      is: "unheard",
      since: f.unheardSince,
      need: "unheard",
    };
  if (session.state === "starting")
    return { ...NOTHING, is: "starting", since: session.since };
  if (inTurn) return { ...NOTHING, is: "working", since: turn.since };
  const waits = waitsNow(f);
  // A goal goes idle as a turn ends, so this holds where nothing says whether another has begun. A later turn may have
  // set a time to look again, or left something running: it goes on by itself then, and nobody has to write to it
  // (githost#1155). A word of its own that it waits on isn't enough: a "thanks" is one too.
  if (
    goal !== null &&
    goal.state === "idle" &&
    f.writtenSince !== true &&
    !(goesOnFrom(session.state) && goesOnByItself(waits))
  )
    return {
      ...NOTHING,
      is: "goal-not-done",
      since: goal.since ?? turn?.since ?? null,
      need: "idle",
      who: goal.setBy,
    };
  // A session that's up and hasn't said a word of its turns has only just come up, or has no plugin to say it.
  if (session.state === "running" && turn === undefined)
    return { ...NOTHING, is: "working", since: session.since };
  if (session.state === "never")
    return { ...NOTHING, is: "not-started", since: null };
  if (session.state === "unbegun")
    return {
      ...NOTHING,
      is: "didnt-start",
      since: session.since,
      cause: session.calledOff === true ? "called-off" : null,
    };
  if (session.state === "none")
    return { ...NOTHING, is: "ended", since: session.since };
  const rested =
    session.state === "running" ? (turn?.since ?? null) : session.since;
  if (waits !== null)
    return {
      ...NOTHING,
      is: "waiting",
      since: waits.since ?? rested,
      until: waits.until,
      who: waits.started === null ? (waits.who ?? null) : null,
      waits,
    };
  // A goal is still being worked on after a turn only where that turn's end said it waits for something.
  if (f.waits === undefined && goal !== null && goal.state === "working")
    return { ...NOTHING, is: "waiting", since: rested };
  return {
    ...NOTHING,
    is: "resting",
    since: rested,
  };
}

/** How somebody reads a state: its label, and the same after an agent's name. */
interface StandingWords {
  readonly label: string;
  readonly says: string;
}
const both = (label: string, says: string) => (): StandingWords => ({
  label,
  says,
});

/** Whoever it waits for, as the reader calls them. */
interface Awaited {
  readonly yours: boolean;
  /** Their name, where the reader may know it. */
  readonly name: string | null;
}

/** What has run out, by name: nothing failed, and somebody can add more. Any other cause's why is a line of its own. */
const SPENT: Partial<Readonly<Record<Cause, StandingWords>>> = {
  budget: { label: "Out of budget", says: "is out of budget" },
  limit: { label: "Out of Claude usage", says: "is out of Claude usage" },
  "machine-minutes": {
    label: "Out of machine minutes",
    says: "is out of machine minutes",
  },
  "machine-limit": {
    label: "At its machine limit",
    says: "is at its machine limit",
  },
};
/** Somebody started it, and nothing has failed: it has yet to be given a way to run. */
const NO_WAY: StandingWords = {
  label: "Can't start yet",
  says: "can't start yet",
};
const ranOut = (cause: Cause | null): boolean =>
  cause !== null && SPENT[cause] !== undefined;

/** What one waits for that it didn't start, where that's one kind of thing and nobody the reader is told of. */
const KINDS: Readonly<Partial<Record<string, string>>> = {
  review: "a review",
  check: "checks to finish",
  merge: "a pull request to be merged",
  message: "a word from somebody",
  mention: "a word from somebody",
  key: "a key",
  agent: "another agent",
};
const awaitedKind = (on: readonly string[]): string => {
  const [kind, ...others] = new Set(on.map((k) => KINDS[k]));
  return kind === undefined || others.length > 0
    ? "somebody or something else"
    : kind;
};

/** A state's words. A state left out doesn't compile. */
const WORDS: Readonly<
  Record<Standing, (s: Stands, who: Awaited) => StandingWords>
> = {
  working: ({ unread }) => ({
    label: "Working",
    says: unread ? "is working, and hasn't read its goal yet" : "is working",
  }),
  starting: both("Starting", "is starting"),
  // It may be an answer that's missing, or a sign-in or a computer of theirs: who is what's always true.
  asking: (_, { yours, name }) => {
    const who = yours ? "you" : (name ?? "somebody");
    return { label: `Waiting for ${who}`, says: `is waiting for ${who}` };
  },
  "says-done": (_, { yours }) => ({
    label: yours ? "Waiting for you" : "Says it's done",
    says: "says its goal is done",
  }),
  // It may have done all of it and said so in its own words: only that nobody has called it done is known (githost#1199).
  "goal-not-done": ({ teamWorks }, { yours }) => ({
    label: yours && teamWorks === false ? "Waiting for you" : "Goal open",
    says:
      teamWorks === true
        ? "stopped for now, while agents it started work"
        : "stopped with its goal still open",
  }),
  waiting: ({ who, waits }, { yours, name }) => {
    if (waits === null) return { label: "Waiting", says: "is waiting" };
    const { started, on, until } = waits;
    if (started?.kind === "command")
      return started.count === 1
        ? {
            label: "Running a command",
            says: "ended its turn, and a command it started is still running",
          }
        : {
            label: "Running commands",
            says: `ended its turn, and ${String(started.count)} commands it started are still running`,
          };
    if (started !== null)
      return { label: "Waiting", says: "is waiting for something it started" };
    const whom = yours ? "you" : name;
    if (who !== null && whom !== null)
      return { label: `Waiting for ${whom}`, says: `is waiting for ${whom}` };
    return on.length === 0 && until !== null
      ? { label: "Waiting", says: "is waiting until a time it set" }
      : { label: "Waiting", says: `is waiting for ${awaitedKind(on)}` };
  },
  "goes-on": ({ cause }) =>
    cause === "limit"
      ? { label: "Out of Claude usage", says: "is out of Claude usage for now" }
      : { label: "Waiting", says: "is waiting, and goes on by itself" },
  stuck: ({ cause }) =>
    cause === "no-way-to-run"
      ? NO_WAY
      : ((cause === null ? undefined : SPENT[cause]) ?? {
          label: "Can't go on",
          says: "can't go on",
        }),
  unheard: both("Not getting messages", "isn't getting messages"),
  resting: both("Resting", "is resting"),
  ended: both("Session ended", "has no session now"),
  "didnt-start": ({ cause }) =>
    cause === "called-off"
      ? { label: "Called off", says: "was called off before it began" }
      : { label: "Didn't start", says: "didn't start" },
  "not-started": both("Not started", "hasn't started yet"),
  stopped: both("Stopped", "is stopped"),
  revoked: both("Revoked", "is revoked"),
  retired: both("Retired", "is retired"),
  unavailable: both("Not available", "isn't available"),
};

/**
 * `s` in words, to the account `reader`, by id or login as the facts have it; null for a reader who isn't signed in.
 * `name`: whoever it waits for, where the reader may know them.
 */
const standingWords = <W extends Who>(
  s: Stands<W>,
  reader: W | null,
  name: string | null = null,
): StandingWords =>
  WORDS[s.is](s, { yours: reader !== null && s.who === reader, name });

export type {
  Standing,
  StandingAsk,
  StandingFacts,
  StandingGoal,
  StandingHold,
  StandingNeed,
  StandingSince,
  StandingWaits,
  StandingWords,
  Stands,
  Who,
};
export { LATE_MS, ranOut, STANDINGS, standingWords, standsOf };

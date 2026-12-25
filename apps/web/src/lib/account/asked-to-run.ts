// The question whether an agent may run something, as its person's page shows it (githost/githost#841).
import type * as Question from "@githost/auth/question";
import { askedTool } from "@githost/lib/asked-tool";
import type { OpenQuestion } from "./agent-state";
import type { AgentSession } from "../sessions";
import { visibleName } from "../visible-name.ts";

/** Who gave an answer, for a sentence: "You allowed this", and through what where it wasn't githost's own page. */
interface AnsweredBy {
  readonly you: boolean;
  /** "with the token laptop-gh", "through the app Claude"; null for the page itself. */
  readonly through: string | null;
}

/** Why a yes that waited is over with nothing run on it. */
const UNUSED = [
  "expired",
  "signed_out",
  "no_access",
  "suspended",
  "left",
] as const;
type Unused = (typeof UNUSED)[number];

/** Its reason, after "It was allowed yesterday". */
function unusedWhy(why: Unused, by: AnsweredBy, short: string): string {
  switch (why) {
    case "expired":
      return ", and a yes is good for a day";
    case "signed_out":
      return !by.you
        ? ", and the sign-in that yes was given on has ended"
        : by.through === null
          ? ", and your yes ended when you signed out"
          : `, ${by.through}, and your yes ended with that`;
    case "no_access":
      return by.you
        ? `, and your yes ended because you can't open ${short}'s machine any more`
        : `, and that yes ended because whoever gave it can't open ${short}'s machine any more`;
    case "suspended":
      return `, and that yes ended when ${short} was stopped`;
    case "left":
      return ", and that yes has ended";
  }
}

/** What became of it, as far as githost knows now. */
type Stands =
  | { readonly kind: "open" }
  /** A question of its own, whose session fell asleep on it: an answer goes to it as a message, which wakes it (#1004). */
  | { readonly kind: "late" }
  /** Answered or closed then, with words for it. `read`: whether it has read them; null where the page can't tell. */
  | {
      readonly kind: "told";
      readonly answered: boolean;
      readonly read: boolean | null;
      readonly at: number;
      readonly by: AnsweredBy;
    }
  /** Closed then without a word: it hears nothing of it, and sleeps on. */
  | {
      readonly kind: "closed-late";
      readonly at: number;
      readonly by: AnsweredBy;
    }
  /** Pressed, and the agent's side hasn't said it has the answer; or it has (`got`), and nothing has come of it so far. */
  | {
      readonly kind: "sending";
      readonly got: boolean;
      readonly at: number;
    }
  /** The agent's side said that the step started, or that it ended with the refusal: never on a press alone. */
  | {
      readonly kind: "refused";
      readonly at: number;
      readonly by: AnsweredBy;
    }
  | {
      readonly kind: "allowed";
      readonly at: number;
      readonly by: AnsweredBy;
      /** How the step went, once it's over: null while it runs, or where nobody says. */
      readonly result: Question.Result | null;
    }
  /** Allowed, for the agent to use when it gets to it (githost/githost#918): nothing has run, and it can be taken back. */
  | {
      readonly kind: "kept";
      readonly at: number;
      readonly until: number;
      readonly by: AnsweredBy;
    }
  /** It ran on a yes that waited, which was given at `allowedAt`. */
  | {
      readonly kind: "ran";
      readonly at: number;
      readonly allowedAt: number;
      readonly by: AnsweredBy;
      readonly result: Question.Result | null;
    }
  /** Nobody had answered when the agent's goal was called done, with this named beside it (githost/githost#1075). */
  | { readonly kind: "goal-done"; readonly at: number }
  /** The yes that waited was taken back before it was used. */
  | { readonly kind: "taken-back"; readonly at: number }
  /** The yes that waited wasn't used in its day, or something ended it first. */
  | {
      readonly kind: "unused";
      readonly allowedAt: number;
      readonly why: Unused;
      readonly by: AnsweredBy;
    }
  /** Answered, and it didn't get there; still open. */
  | { readonly kind: "unreached" }
  /**
   * Answered where the agent runs. `late` when somebody's answer here came after, and so changed nothing; `ends` when a
   * yes given here was waiting to be used, which that answer ended (githost/githost#1004).
   */
  | {
      readonly kind: "elsewhere";
      readonly allowed: boolean;
      readonly at: number;
      readonly late: boolean;
      readonly ends: boolean;
    }
  /** Still waiting where the agent runs, and nowhere else. */
  | { readonly kind: "only-there" }
  /** Allowed, and the step never started. */
  | { readonly kind: "not-run" }
  /** The agent's side took the answer, and hasn't said how it ended: its computer may have dropped just then. */
  | { readonly kind: "unknown" }
  /** Its session slept or ended, and the question with it. */
  | { readonly kind: "gone" };

interface AskedToRun {
  readonly id: string;
  /** Of the words shown: an answer names it, so it answers these and no others. Null once settled. */
  readonly digest: string | null;
  /** Claude Code's name for the tool: "Bash", "Edit". */
  readonly tool: string;
  /** What the tool was given, as the JSON its computer sent; null once settled, or where none of it came. */
  readonly input: string | null;
  /** What a connected server says its tool does, in the server's words; null for any other tool, or where none came. */
  readonly serverSays: string | null;
  /** The folder it runs in, as its computer names it; null where Claude Code didn't say. */
  readonly folder: string | null;
  /** Which of the agent's helpers asks; null for the agent itself. */
  readonly helper: string | null;
  /** False: the agent was refused and went on, so nothing of it waits, and a yes is kept for it (githost/githost#918). */
  readonly held: boolean;
  /** Its repository's rule that had it ask; null where Claude Code named none. */
  readonly rule: string | null;
  /** Somebody said no to the very same step before. */
  readonly saidNo: { readonly you: boolean; readonly at: number } | null;
  /** Why not all of it is here: a secret masked, too long to carry, or answering here is off in that window. */
  readonly hidden: Question.Hidden | null;
  /** When it was asked, or asked again: which messages it had read goes by this. */
  readonly since: number;
  /** When it was first asked, which is how long it has been held up: its computer may have slept since. */
  readonly firstAsked: number;
  /** What may be answered here now, as the write will judge it. */
  readonly may: {
    readonly allow: boolean;
    readonly refuse: boolean;
    /** A question of the agent's own, answered with choices and words. */
    readonly reply: boolean;
    /** A yes that waits, taken back. */
    readonly back: boolean;
  };
  /** The reader's own answer, just now, wasn't taken: somebody's was first, or what it asks changed. */
  readonly tried: boolean;
  readonly stands: Stands;
}

/** A step the agent went on without, that nobody has answered: Done names it and closes it (githost/githost#1075). */
interface StillAsked {
  readonly id: string;
  /** What it would do, on one line. */
  readonly what: string;
}

/** The one question a page shows, and how many more wait after it. */
interface Asked {
  readonly ask: AskedToRun;
  readonly more: number;
  /** Every step it went on without that nobody has answered, the one shown among them. */
  readonly unanswered: readonly StillAsked[];
  /** Other yeses that wait to be used: what each is for, by the question's id. */
  readonly kept: readonly { readonly id: string; readonly what: string }[];
  /**
   * Why an answer given here now would reach nobody: the agent's computer isn't connected (`offline`), or nothing there
   * is listening for one (`unheard`). Null where one may, or where githost can't tell.
   */
  readonly away: "offline" | "unheard" | null;
}

/** How often a page looks whether an agent that was away can take an answer again. */
const BACK_MS = 15_000;
/** One that has only just asked may not be listening for half a second: the page looks again at once. */
const JUST_ASKED_MS = 5_000;

/** How long its computer's own word that a question is over may take to come. */
const WORD_COMES_MS = 30_000;

/**
 * When the page looks again by itself. With an answer on its way: soon, and less often the longer nothing comes of it.
 * With nobody there to take one: until somebody is. Otherwise null, since the agent's own stamp says when to.
 */
const looksAgainAt = (
  { ask: { stands, since }, away }: Pick<Asked, "ask" | "away">,
  now: number,
): number | null =>
  stands.kind === "sending" || (stands.kind === "told" && stands.read === false)
    ? now + Math.max(2_000, (now - stands.at) / 4)
    : away !== null && (stands.kind === "open" || stands.kind === "unreached")
      ? now + (now - since < JUST_ASKED_MS ? 1_000 : BACK_MS)
      : null;

/**
 * Its session's word that a question waits comes from its computer too, some seconds after the answer. Until when the
 * page goes by the answer, with nothing else open: past that, whatever still waits there is something else. Null for
 * a question nobody just answered.
 */
const answeredFor = (
  { ask: { stands }, more }: Pick<Asked, "ask" | "more">,
  now: number,
): number | null => {
  const at =
    (stands.kind === "sending" && stands.got) ||
    stands.kind === "allowed" ||
    stands.kind === "refused" ||
    stands.kind === "elsewhere"
      ? stands.at
      : null;
  return at !== null && more === 0 && now < at + WORD_COMES_MS
    ? at + WORD_COMES_MS
    : null;
};

/**
 * Whether an agent's page asks its account for a question to show. What its session says is no more than a hint, since
 * two things there tell it: githost's plugin while it's up, and its computer, which may have gone before it could say.
 * So asleep, whatever its session says, its person's page looks: what it asked can still be answered (githost/githost#1004).
 * On githost's own machine it goes on meanwhile, awake or not, and only its account knows (githost/githost#918).
 */
function mayHaveAsked(of: {
  readonly question: Pick<OpenQuestion, "mine" | "permission"> | null;
  /** The reader may type where it runs. */
  readonly canAct: boolean;
  readonly newest: Pick<AgentSession, "state" | "place"> | undefined;
  /** The address names a question. */
  readonly named: boolean;
  /** The reader is asked whether its goal is done, and Done says what it still asks. */
  readonly answering: boolean;
}): boolean {
  return (
    of.named ||
    of.answering ||
    (of.question !== null && of.question.mine && of.question.permission) ||
    (of.canAct &&
      (of.newest?.place === "githost" || of.newest?.state === "asleep"))
  );
}

/** The address's word for the oldest that waits, in place of a question's id. */
const NEXT = "next";
/** How long after it ended a question stays on the page, with nothing else waiting. */
const SAID_FOR_MS = 10 * 60_000;

const byOf = (
  q: Pick<Question.View, "answeredBy" | "through">,
  viewerId: number | null,
): AnsweredBy => {
  const name = q.through?.name ?? null;
  return {
    you: viewerId !== null && q.answeredBy === viewerId,
    through:
      q.through?.kind === "token"
        ? `with ${name === null ? "a token" : `the token ${name}`}`
        : q.through?.kind === "connector"
          ? `through ${name === null ? "a connected app" : `the app ${name}`}`
          : null,
  };
};

function standsOf(
  q: Pick<
    Question.View,
    | "state"
    | "ended"
    | "endedAt"
    | "askedAt"
    | "answer"
    | "answeredBy"
    | "answeredAt"
    | "takenAt"
    | "goodUntil"
    | "held"
    | "through"
    | "message"
    | "result"
  >,
  viewerId: number | null,
  tried: boolean,
  notes: readonly Written[],
): Stands {
  const at = q.endedAt ?? q.askedAt;
  switch (q.state) {
    case "open":
      return { kind: "open" };
    case "late":
      return { kind: "late" };
    case "missed":
      return { kind: "unreached" };
    case "sending":
      return { kind: "sending", got: false, at: q.answeredAt ?? at };
    case "taken":
      // A yes that waited may be hours old: what's on its way began when it was used.
      return {
        kind: "sending",
        got: true,
        at: (q.held ? q.answeredAt : q.takenAt) ?? at,
      };
    case "allowed":
      return {
        kind: "kept",
        at: q.answeredAt ?? at,
        until: q.goodUntil ?? at,
        by: byOf(q, viewerId),
      };
    case "over":
  }
  if (!q.held && q.answer === "yes" && q.answeredAt !== null) {
    const allowedAt = q.answeredAt;
    if (q.ended === "allowed")
      return {
        kind: "ran",
        at,
        allowedAt,
        by: byOf(q, viewerId),
        result: q.result,
      };
    const why = UNUSED.find((u) => u === q.ended);
    if (why !== undefined)
      return { kind: "unused", allowedAt, why, by: byOf(q, viewerId) };
  }
  switch (q.ended) {
    case "taken_back":
      return { kind: "taken-back", at };
    case "goal_done":
      return { kind: "goal-done", at };
    case "told": {
      const note = notes.find((n) => n.id === q.message);
      return {
        kind: "told",
        answered: q.answer === "reply",
        read: note === undefined ? null : note.heard !== null,
        at,
        by: byOf(q, viewerId),
      };
    }
    case "allowed":
      return {
        kind: "allowed",
        at,
        by: byOf(q, viewerId),
        result: q.result,
      };
    case "refused":
      // Its window took every other no before it ended with it, and an answer nobody took isn't kept.
      return {
        kind:
          q.held && q.takenAt === null && q.answeredAt !== null
            ? "closed-late"
            : "refused",
        at,
        by: byOf(q, viewerId),
      };
    case "allowed_there":
    case "refused_there": {
      const ends = !q.held && q.answer === "yes";
      return {
        kind: "elsewhere",
        allowed: q.ended === "allowed_there",
        at,
        late: !ends && (tried || q.answer !== null),
        ends,
      };
    }
    case "only_there":
      return { kind: "only-there" };
    case "not_run":
      return { kind: "not-run" };
    case "left":
    case "expired":
      return { kind: "gone" };
    default:
      return { kind: "unknown" };
  }
}

/** What a step does, on one line: its command, or the file it changes. */
function whatOf(tool: string, input: string | null): string {
  const runs = askedTool(tool, input);
  return runs.path ?? runs.shown[0]?.text ?? runs.wants;
}

/** The most of a step that's named beside Done, in characters: its own card has all of it. */
const NAMED_MOST = 200;

/**
 * What Done names and closes. Not what Claude Code stands still for, nor what a session fell asleep on: those end where
 * they were asked.
 */
const stillAsked = (list: Pick<Question.List, "open">): readonly StillAsked[] =>
  list.open
    .filter((q) => !q.held && q.state === "open")
    .map((q) => {
      const what = visibleName(whatOf(q.tool, q.input).replace(/\s+/g, " "));
      return {
        id: q.id,
        what:
          what.length > NAMED_MOST
            ? what.slice(0, NAMED_MOST).toWellFormed().trimEnd() + "…"
            : what,
      };
    });

/**
 * The question to show: the one `named` in the address, for as long as it's worth reading, so that no other ever takes
 * its place under somebody's finger; else, or with NEXT, the oldest that waits. Asked for the next with none waiting,
 * the last to end: Home hears of an answer a little late, and whoever came from there reads that it's answered.
 */
function shownOf(
  list: Question.List,
  named: string | null,
  viewer: { readonly id: number | null; readonly tried: boolean },
  /** The agent's computer isn't connected, as the page's own list of them says. A wait open just now (`there`) wins. */
  offline: boolean,
  now: number,
  /** What was written to the agent, as its page has it: an answer it got as a message is one of these. */
  notes: readonly Written[] = [],
): Asked | null {
  const waiting = list.open.filter((o) => o.state !== "allowed");
  const kept = list.open.filter((o) => o.state === "allowed");
  const [oldest] = waiting;
  const byName =
    named === NEXT
      ? oldest === undefined
        ? list.ended.toSorted((a, b) => (b.endedAt ?? 0) - (a.endedAt ?? 0))[0]
        : undefined
      : [...list.open, ...list.ended].find((q) => q.id === named);
  const stale =
    byName?.endedAt != null &&
    now - byName.endedAt > SAID_FOR_MS &&
    oldest === undefined;
  const q = byName ?? oldest ?? kept.at(-1);
  if (q === undefined || stale) return null;
  const tried = viewer.tried && q === byName;
  return {
    ask: {
      id: q.id,
      digest: q.digest,
      tool: q.tool,
      input: q.input === "" ? null : q.input,
      serverSays:
        askedTool(q.tool, q.input).kind === "server" ? q.reason : null,
      folder: q.folder,
      helper: q.helper,
      hidden: q.hidden,
      since: q.askedAt,
      firstAsked: q.firstAskedAt ?? q.askedAt,
      held: q.held,
      rule: q.rule,
      saidNo:
        q.saidNo === null
          ? null
          : { you: q.saidNo.by === viewer.id, at: q.saidNo.at },
      may: {
        allow: q.can.includes("yes"),
        refuse: q.can.includes("no"),
        reply: q.can.includes("reply"),
        back: q.can.includes("back"),
      },
      tried,
      stands: standsOf(q, viewer.id, tried, notes),
    },
    more: waiting.filter((o) => o !== q).length,
    unanswered: stillAsked(list),
    kept: kept
      .filter((o) => o !== q)
      .map((o) => ({ id: o.id, what: whatOf(o.tool, o.input) })),
    // An answer to one that nothing holds needs nobody there.
    away:
      !q.held || list.there === true
        ? null
        : offline
          ? "offline"
          : list.there === false
            ? "unheard"
            : null,
  };
}

/**
 * What goes with the conversation `session` when somebody deletes it, as a sentence for its confirmation: what the
 * agent asked there and went on without, and yeses it hasn't used (githost/githost#918). Null for neither.
 */
function goesWith(
  open: Question.List["open"],
  session: string,
  viewerId: number | null,
  short: string,
): string | null {
  const its = open.filter((q) => !q.held && q.session === session);
  const yeses = its.filter((q) => q.state === "allowed");
  const asks = its.filter(
    (q) => q.state === "open" || q.state === "late",
  ).length;
  const yours = yeses.every((q) => q.answeredBy === viewerId);
  const parts = [
    ...(asks === 0
      ? []
      : [asks === 1 ? "open question" : `${String(asks)} open questions`]),
    ...(yeses.length === 0
      ? []
      : [
          `${yeses.length === 1 ? "the yes" : `the ${String(yeses.length)} yeses`} ${yours ? "you gave" : "it was given"}`,
        ]),
  ];
  const [first] = parts;
  if (first === undefined) return null;
  const all =
    asks === 0
      ? first.slice(0, 1).toUpperCase() + first.slice(1)
      : `${short}'s ${parts.join(" and ")}`;
  return `${all} ${asks + yeses.length === 1 ? "goes" : "go"} with it.`;
}

/** Something written to the agent, as its page's stream has it (profile.ts StreamEntry). */
interface Written {
  readonly id: string;
  readonly from: string;
  readonly text: string;
  readonly heard: { readonly at: number } | null;
}

/**
 * The newest thing `reader` wrote that the agent had read when it asked, so it may be why. One written since, or not
 * read yet, can't be, and would be a false reason to say yes.
 */
function readBefore(
  notes: readonly Omit<Written, "id">[],
  reader: string,
  askedAt: number,
): string | null {
  let last: { at: number; text: string } | null = null;
  for (const { from, text, heard } of notes)
    if (
      from === reader &&
      heard !== null &&
      heard.at <= askedAt &&
      (last === null || heard.at > last.at)
    )
      last = { at: heard.at, text };
  return last === null ? null : ownWords(last.text);
}

/** Their own words in it: what an answer quotes above them (question-reply-ops.ts) is the agent's. All of it, where that's all there is. */
function ownWords(text: string): string {
  const own = text
    .split("\n")
    .filter((line) => !line.startsWith(">"))
    .join("\n")
    .trim();
  return own === "" ? text : own;
}

/**
 * Where in an agent's own folder a step would run, from its repository's name on: `harbor/src`, and "" for that folder
 * itself. Null for anywhere
 * else, which is said whole. Only where githost's runner keeps an agent's folder in a home, from its first letter: a folder of
 * that name made anywhere else, or one that climbs out again, never passes for it.
 */
function inOwnFolder(folder: string, agent: string): string | null {
  const kept =
    /^(?:\/root|\/(?:home|Users)\/[^/]+)\/\.(?:githostd|githost-runner)\/agents\/(.+)$/su.exec(
      folder,
    )?.[1];
  if (kept === agent) return "";
  if (kept?.startsWith(`${agent}/`) !== true) return null;
  const within = kept.slice(agent.length + 1);
  return within.split("/").some((s) => s === "" || s === "." || s === "..")
    ? null
    : within;
}

export {
  NEXT,
  goesWith,
  answeredFor,
  inOwnFolder,
  looksAgainAt,
  mayHaveAsked,
  readBefore,
  shownOf,
  standsOf,
  stillAsked,
  unusedWhy,
};
export type { Asked, AskedToRun, AnsweredBy, Stands, StillAsked, Written };

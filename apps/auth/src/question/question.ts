// The question aspect's types: what an agent's Claude Code asked a person, such as whether it may run a command,
// kept so that somebody can answer it on githost without going to the agent's computer (githost/githost#841).

import { askedTool, mayAllow } from "@githost/lib/asked-tool";

/** The most an input runs to, in UTF-8 bytes. A longer one is sent cut, and can't be allowed here. */
const MAX_INPUT = 100_000;
/** What else is sent with it, and the words with an answer, in characters. */
const MAX_REASON = 4_000;
const MAX_WORDS = 10_000;
/** Open in one session at once. Past it, a question is asked only where the agent runs. */
const MAX_OPEN = 8;
/** An answer nobody took by then is withdrawn: whoever gave it is told it didn't arrive. */
const TAKE_WITHIN_MS = 30_000;
/** Taken, and nothing said of how it ended by then: the words go, and how it ended isn't known. */
const ENDS_WITHIN_MS = 5 * 60_000;
/** Nobody has answered by then: the person who may hears of it, on their phone too. */
const TELL_AFTER_MS = 30_000;
/** A computer that died without a word: its question is over then, as its session is. */
const OPEN_FOR_MS = 12 * 60 * 60_000;
/** The most questions of an agent's that keep their words after its session fell asleep, the newest (late-ops.ts). */
const MAX_LATE = 8;
/** The newest kept of those a person answered, and as many of the others. */
const KEPT = 100;

/**
 * Why the input isn't all of what the step would do: something was masked in it, or it was too long. Or nothing of it
 * came and only the terminal can answer: answering from githost is `off` in that window, a data `rule` covers the
 * Claude account there, Claude Code left `unsaid` whether one does, or whose window it is hasn't said that what's said
 * there may go to githost (`unshared`, githost/githost#1005).
 */
const HIDDEN = ["masked", "long", "off", "rule", "unsaid", "unshared"] as const;
type QuestionHidden = (typeof HIDDEN)[number];
/** Whether nothing of what's asked came: it's answered where the agent runs. */
const staysThere = (hidden: QuestionHidden | null): boolean =>
  hidden === "off" || untold(hidden);
/** Whether only that something is asked may be told, and not even which tool it is. */
const untold = (hidden: QuestionHidden | null): boolean =>
  hidden === "rule" || hidden === "unsaid" || hidden === "unshared";
/** `reply`: what the person says to a question of the agent's own (githost/githost#948). It allows nothing. */
type QuestionAnswer = "yes" | "no" | "reply";
/** What a person may press: an answer, or `back`, a yes nobody has used taken back (githost/githost#918). */
type QuestionPress = QuestionAnswer | "back";

/** What they said to one of the questions asked together: the choices picked, by place, their own words, or both. */
interface QuestionReply {
  readonly picked: readonly number[];
  readonly words: string | null;
}

/**
 * How a question ended. The plugin's word: `allowed` or `refused` by an answer from githost, `allowed_there` or
 * `refused_there` where the agent runs, `not_run` (allowed, and the step never started), or `only_there` (the plugin
 * couldn't go on holding it, so it's answered where the agent runs). githost's own: its session slept, ended or went on elsewhere (`left`), nobody
 * answered for OPEN_FOR_MS (`expired`), or an answer was taken and nothing was said of it since (`unknown`). For one
 * nothing holds (permission.ts), a yes nobody used in a day is `expired`, one that was taken back is `taken_back`. One
 * may also end with the sign-in or token it was given on (`signed_out`), with its giver's way into the agent's machine
 * (`no_access`), or as the agent was suspended (`suspended`). `left` is what went with its conversation, with the
 * agent's retirement, or as somebody else took the agent over. `goal_done`: nobody had answered when somebody who could
 * have called the agent's goal done, with the question named beside it (githost/githost#1075). `told`: answered after its session fell asleep, so the
 * agent hears of it as a message (late-ops.ts).
 */
const SAID = [
  "allowed",
  "refused",
  "allowed_there",
  "refused_there",
  "not_run",
  "only_there",
] as const;
type QuestionSaid = (typeof SAID)[number];
/** How a step allowed on githost went, once it had run: said only by the plugin that ran it (githost/githost#948). */
const RESULTS = ["finished", "failed"] as const;
type QuestionResult = (typeof RESULTS)[number];
type QuestionEnded =
  | QuestionSaid
  | "left"
  | "expired"
  | "unknown"
  | "taken_back"
  | "signed_out"
  | "no_access"
  | "suspended"
  | "goal_done"
  | "told";

/** What a person answered through: their browser, a token by its id and name, or an app they connected. */
interface QuestionThrough {
  readonly kind: string;
  readonly id: string | null;
  readonly name: string | null;
}

/** Which of the agent's sessions says so: its token names a runner's; a window opened by hand says its generation. */
interface QuestionFrom {
  readonly live: number | null;
}

/** POST /questions: the agent's own session, as Claude Code asks and a person can answer. */
interface QuestionOpenBody extends QuestionFrom {
  /** Claude Code's id for the step: the same step sent again is one question. */
  readonly step: string;
  readonly tool: string;
  /** The step's whole input as one string, as a person is to read it. */
  readonly input: string;
  /** That string's SHA-256, in hex. */
  readonly digest: string;
  readonly hidden: QuestionHidden | null;
  /** What the agent says it's for, the folder it runs in, and which of its helpers asks. */
  readonly reason: string | null;
  readonly folder: string | null;
  readonly helper: string | null;
  /** On a person's computer or codespace: that Claude Code says no data rule covers the conversation. */
  readonly noRule: boolean;
  /** Whether Claude Code stands still for the answer. Where it doesn't, what in the settings had it asked. */
  readonly held: boolean;
  readonly rule: string | null;
  /** Held, and the plugin knows to come for a yes that waits already (`use`): one that doesn't is asked for anew. */
  readonly uses: boolean;
  /**
   * The plugin can read `run`, and hasn't told the agent yet where this very command is allowed. Without it, as from a
   * plugin before this or once it has told it, the person is asked.
   */
  readonly points: boolean;
}

/** `moved`: the agent isn't live there any more, and nothing was kept. */
type QuestionOpened =
  | { readonly moved: true }
  | {
      readonly moved: false;
      readonly id: string;
      /** As it was asked: a release that keeps none that nothing holds doesn't say false. */
      readonly held: boolean;
      /** Whether a yes is waiting for the same step already, to be used: `id` is that yes's. */
      readonly allowed: boolean;
      /** Nearly this is allowed, and hasn't run: what runs it. Nobody is asked, and `id` is that yes's. */
      readonly run?: string | undefined;
      /** The folder it's allowed in. */
      readonly folder?: string | undefined;
      /** What it's allowed with besides the command, each as `name: value`: without them it's another step. */
      readonly settings?: readonly string[] | undefined;
      /** What's allowed is one command of the line that was asked for; otherwise it's the same one, in another folder. */
      readonly part?: true | undefined;
    };

/** POST /questions/use: the step Claude Code would ask about, whole. */
interface QuestionUseBody {
  readonly step: string;
  readonly tool: string;
  readonly input: string;
  readonly folder: string | null;
}

/** The yes that waited for it, used now; null for none. */
interface QuestionUsed {
  readonly yes: { readonly id: string } | null;
}

/** A yes that waits for its step, with the step whole. */
interface QuestionAllowed {
  readonly id: string;
  readonly tool: string;
  readonly input: string;
  /** Where it's good. */
  readonly folder: string | null;
}

/** GET /questions/allowed: the yeses nobody has used, for the agent they were given to. */
interface QuestionAllowedList {
  readonly allowed: readonly QuestionAllowed[];
}

/** POST /questions/:id/take: the answer, for the plugin that asked. Null: none to take. */
interface QuestionTaken {
  readonly answer: {
    readonly answer: QuestionAnswer;
    readonly words: string | null;
    /** With a `reply`: one for each question, in the order they were asked. */
    readonly replies: readonly QuestionReply[] | null;
    /** What was answered, for the plugin to compare with what it holds before a yes. */
    readonly digest: string;
  } | null;
}

/** POST /questions/:id/over: how it ended, as the plugin saw it. */
interface QuestionOverBody extends QuestionFrom {
  readonly how: QuestionSaid;
  /** With `allowed`: how the step went. It may come after how it ended, or in its place. */
  readonly result: QuestionResult | null;
}

/** POST /questions/:id/answer: a person who may type where the agent runs. */
interface QuestionAnswerBody {
  /** The digest of what they were shown. */
  readonly digest: string;
  readonly answer: QuestionPress;
  /** What to tell the agent, with a no. */
  readonly words: string | null;
  /** With a `reply`, and only then: one for each question, in the order they were asked. */
  readonly replies: readonly QuestionReply[] | null;
}

/**
 * Where a question stands: nobody has answered (`open`), an answer is on its way (`sending`) or wasn't taken in
 * time (`missed`, and it can be answered again), the plugin has it (`taken`), or it's `over`. One nothing holds is
 * `allowed` while its yes waits to be used. `late`: its session fell asleep on it. Nothing waits there any more, and it
 * can still be answered (githost/githost#1004).
 */
type QuestionState =
  | "open"
  | "sending"
  | "missed"
  | "allowed"
  | "taken"
  | "late"
  | "over";

interface QuestionVal {
  readonly id: string;
  readonly session: string;
  readonly live: number | null;
  readonly step: string;
  readonly tool: string;
  readonly input: string | null;
  readonly digest: string;
  readonly hidden: QuestionHidden | null;
  readonly reason: string | null;
  readonly folder: string | null;
  readonly helper: string | null;
  /** When it was last asked: how long it stays open, and which asking a yes is to, go by this. */
  readonly askedAt: number;
  /** When it was first asked, where githost gave it up and it was asked again; null where it was asked once. */
  readonly firstAskedAt: number | null;
  readonly answer: QuestionAnswer | null;
  /** What was said with a no; the replies as JSON, with a `reply`. */
  readonly words: string | null;
  readonly answeredBy: number | null;
  readonly through: QuestionThrough | null;
  readonly answeredAt: number | null;
  readonly takenAt: number | null;
  readonly missedAt: number | null;
  readonly ended: QuestionEnded | null;
  readonly endedAt: number | null;
  /** Whose computer or codespace it was asked on: a person's id or an organization's; null where that isn't known. */
  readonly whose: number | null;
  /** When it was answered late (`told`), or closed then. */
  readonly lateAt: number | null;
  /** What stands for the step (PermissionOps.sameOf), and the id of the computer it was asked on. */
  readonly same: string | null;
  readonly runner: string | null;
  /** How its step went, once it ran. */
  readonly result: QuestionResult | null;
}

/** Whom the agent's question was told to, or is to be, until they've heard that it's over. */
interface QuestionNotice {
  readonly person: number;
  readonly at: number;
  readonly title: string;
  readonly sent: boolean;
  readonly over: boolean;
}

/** One as a person who may answer it reads it. */
interface QuestionView extends Omit<
  QuestionVal,
  "live" | "step" | "words" | "digest" | "whose" | "lateAt" | "same" | "runner"
> {
  /** Answered after its session fell asleep: the id of the message to the agent that the answer became. */
  readonly message: string | null;
  /** Null once it's over, but to whoever answered it; so is which token or app they answered through. */
  readonly digest: string | null;
  /** False: the agent went on without an answer, and `rule` is what had it asked (githost/githost#918). */
  readonly held: boolean;
  readonly rule: string | null;
  /** While a yes waits to be used: until when it's good. */
  readonly goodUntil: number | null;
  /** While one nothing holds is open: who last said no to the very same step, and when. */
  readonly saidNo: { readonly by: number; readonly at: number } | null;
  readonly state: QuestionState;
  /** What may be answered to it here now (answersTo): the write refuses anything else, whoever sends it. */
  readonly can: readonly QuestionPress[];
}

/** GET /questions. */
interface QuestionList {
  /** Still open, the oldest first, whole; then the late ones, the same way. */
  readonly open: readonly QuestionView[];
  /** The newest that ended, the latest first, with none of their words. */
  readonly ended: readonly QuestionView[];
  /** With one open: whether the plugin that asked is there to take an answer. Null where githost can't tell. */
  readonly there: boolean | null;
}

/** POST /questions/:id/answer's answer: the question as it stands, and whether the plugin that asked was there. */
interface QuestionAnswered {
  readonly question: QuestionView;
  readonly there: boolean;
}

/** Where a kept question stands at `now`. */
function stateOf(
  q: Pick<
    QuestionVal,
    "input" | "endedAt" | "takenAt" | "answeredAt" | "missedAt"
  >,
  now: number,
): QuestionState {
  // Its words go as it ends, but for one that can still be answered.
  if (q.endedAt !== null) return q.input === null ? "over" : "late";
  if (q.takenAt !== null) return "taken";
  if (q.answeredAt !== null)
    return now < q.answeredAt + TAKE_WITHIN_MS ? "sending" : "missed";
  return q.missedAt === null ? "open" : "missed";
}

/**
 * What a question may be answered here, asked by the write and shown to the page, so that REST or a connected app
 * can't allow what the page wouldn't. Nothing for a tool nobody here can show whole, such as a plan. The plugin hears a
 * command or an edit start, and a page, a search or a server's tool only as it finishes. A no given here after a yes in
 * the terminal is called no refusal meanwhile, and ends as allowed there: the plugin goes by how the step ended. No yes
 * to what holds a part back, or isn't what that tool is given. The agent's own question is replied to and never allowed,
 * with a part masked too, since a reply runs nothing; but not one that was cut.
 */
function answersTo(
  q: Pick<
    QuestionVal,
    | "tool"
    | "input"
    | "hidden"
    | "endedAt"
    | "takenAt"
    | "answeredAt"
    | "missedAt"
  >,
  now: number,
): readonly QuestionAnswer[] {
  const state = stateOf(q, now);
  if (
    askedTool(q.tool, null).kind === "other" ||
    staysThere(q.hidden) ||
    (state !== "open" && state !== "missed" && state !== "late")
  )
    return [];
  if (q.hidden === null && mayAllow(q.tool, q.input)) return ["yes", "no"];
  return q.hidden !== "long" && askedTool(q.tool, q.input).asks.length > 0
    ? ["reply", "no"]
    : ["no"];
}

/** How the id of the message that says each answer to a step ends, after the question's own (question/said). */
const SAID_AS = { yes: "a", no: "b", back: "c" } as const;

/** The question a message says yes to, by the message's id; undefined for any other message. */
const yesIn = (messageId: string): string | undefined =>
  /^([0-9a-f]{20})a$/.exec(messageId)?.[1];

export type {
  QuestionAllowed as Allowed,
  QuestionAllowedList as AllowedList,
  QuestionAnswer as Answer,
  QuestionAnswerBody as AnswerBody,
  QuestionAnswered as Answered,
  QuestionEnded as Ended,
  QuestionFrom as From,
  QuestionHidden as Hidden,
  QuestionList as List,
  QuestionNotice as Notice,
  QuestionOpenBody as OpenBody,
  QuestionOpened as Opened,
  QuestionOverBody as OverBody,
  QuestionPress as Press,
  QuestionReply as Reply,
  QuestionResult as Result,
  QuestionSaid as Said,
  QuestionState as State,
  QuestionTaken as Taken,
  QuestionThrough as Through,
  QuestionUseBody as UseBody,
  QuestionUsed as Used,
  QuestionVal as Val,
  QuestionView as View,
};
export {
  ENDS_WITHIN_MS,
  HIDDEN,
  KEPT,
  MAX_INPUT,
  MAX_LATE,
  MAX_OPEN,
  MAX_REASON,
  MAX_WORDS,
  OPEN_FOR_MS,
  RESULTS,
  SAID,
  SAID_AS,
  TAKE_WITHIN_MS,
  TELL_AFTER_MS,
  answersTo,
  stateOf,
  staysThere,
  untold,
  yesIn,
};

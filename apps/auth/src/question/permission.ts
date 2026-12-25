// A question nothing holds (githost/githost#918): an agent on githost's own machine asked its person for something its
// repository says to ask about, was refused, and went on. Its yes waits there, and one step may run on it. So does the
// yes to a step on somebody's own computer whose session had fallen asleep on it by then (githost/githost#1004).
import type * as Question from "./question.ts";

/** Open at once, yeses that wait included. They never count against the questions Claude Code stands still for. */
const MAX_OPEN = 20;
/** A yes nobody has used by then is over. */
const GOOD_FOR_MS = 24 * 60 * 60_000;
/** What a rule is said in, in characters. */
const MAX_RULE = 1_000;

/** How one ended after its step ran, or didn't, as the plugin saw it. */
const RAN = ["allowed", "not_run"] as const;

interface PermissionVal {
  readonly id: string;
  readonly session: string;
  readonly helper: string | null;
  readonly tool: string;
  readonly input: string | null;
  readonly digest: string;
  readonly same: string | null;
  readonly reason: string | null;
  readonly rule: string | null;
  readonly folder: string | null;
  readonly askedAt: number;
  readonly answer: "yes" | "no" | null;
  readonly answeredBy: number | null;
  readonly through: Question.Through | null;
  readonly openedWith: string | null;
  readonly answeredAt: number | null;
  readonly usedStep: string | null;
  readonly usedAt: number | null;
  readonly ended: Question.Ended | null;
  readonly endedAt: number | null;
  /** How its step went, once it ran. */
  readonly result: Question.Result | null;
  /**
   * The computer or codespace it was asked on, by its id, which alone runs it, and whose that is: a person's id or an
   * organization's. Null for githost's own machine.
   */
  readonly runner: string | null;
  readonly whose: number | null;
}

/** How much an agent waits for its answer: it goes on with other work, it has stopped, or Claude Code stands still for it. */
const WAITS = { goesOn: 0, stopped: 1, held: 2 } as const;
type Waits = (typeof WAITS)[keyof typeof WAITS];

/** How the line in a person's Inbox stands about what nobody has answered (permission-line-ops.ts). */
interface PermissionLine {
  readonly person: number;
  readonly at: number;
  /** The step or the question it's about, by its id, and the digest of what it asks; null once none is left. */
  readonly ask: string | null;
  readonly digest: string | null;
  readonly waits: Waits;
  /** The most it has waited when their phone rang for it; `goesOn` where it hasn't rung. */
  readonly rung: Waits;
  readonly sent: boolean;
}

/** When a yes is over by itself; null where there's none. */
const goodUntil = (
  q: Pick<PermissionVal, "answer" | "answeredAt">,
): number | null =>
  q.answer === "yes" && q.answeredAt !== null
    ? q.answeredAt + GOOD_FOR_MS
    : null;

function stateOf(
  q: Pick<PermissionVal, "answer" | "usedAt" | "endedAt">,
): Question.State {
  if (q.endedAt !== null) return "over";
  if (q.answer === null) return "open";
  return q.usedAt === null ? "allowed" : "taken";
}

/** What may be said to it here now. */
function answersTo(
  q: Pick<PermissionVal, "answer" | "usedAt" | "endedAt">,
): readonly Question.Press[] {
  switch (stateOf(q)) {
    case "open":
      return ["yes", "no"];
    case "allowed":
      return ["back"];
    default:
      return [];
  }
}

/** A yes that waits for nearly what the agent asks for, and what runs it: Question.Opened's, where nobody is asked. */
interface PermissionNear {
  readonly id: string;
  readonly run: string;
  readonly folder: string;
  readonly settings: readonly string[];
  readonly part?: true;
}

export type {
  PermissionLine as Line,
  PermissionNear as Near,
  PermissionVal as Val,
  Waits,
};
export {
  WAITS,
  GOOD_FOR_MS,
  MAX_OPEN,
  MAX_RULE,
  RAN,
  answersTo,
  goodUntil,
  stateOf,
};

// Why an agent's turn failed, in githost's words from a fixed few. Claude Code's own error text is part
// of the session's transcript, which only the agent, its owner and its chain read, and a failed turn's
// why reaches whoever sees the session. githostd says its cause's sentence (cause.rs) and none of that
// text. But a runner is a program on somebody's computer, whose word githost can't vouch for, so the
// runner's queue, auth and the Tenant each pass what they're told through here before keeping it.

import { isModelName } from "./agent-model.ts";

/** What anything but githostd's own sentences is said as. */
const REFUSED = "Claude's API refused the turn";

/** A failed turn's causes as githostd says them (cause.rs `sentence`), said as they are. */
const SENTENCES: ReadonlySet<string> = new Set([
  // Auth reads "budget is spent" in it, to wake it once it's funded (session.ts waitsOnBudget).
  "Its budget is spent: funding it wakes it, with its memory.",
  "It has no working sign-in for the model.",
  "The model refused its last turn, and would refuse it again.",
  "Its model wasn't found.",
  // Auth reads these words too, to wake it when it's started again (ending.ts, session.ts waitsOnKey).
  "There's no secret for its model that it can use.",
  // Auth reads these words for its cause too (ending.ts).
  "It hasn't answered since it was last started, though it was tried again.",
]);

/**
 * A model nobody has, named: the one sentence with a word of its own in it. The word is what the agent
 * was started on, which whoever started it wrote, and only what reads as a model's name passes.
 */
const NO_MODEL = /^There's no model named (\S+) that it can use\.$/;

const TURN = /^(failed: )?its last turn failed: ?/;

/** A failed turn's why as its cause: githostd's own sentence, or REFUSED. Nothing else is in it. */
function failedCause(text: string): string {
  return SENTENCES.has(text) || isModelName(NO_MODEL.exec(text)?.[1])
    ? text
    : REFUSED;
}

/** Why a session moved, a failed turn's as its cause. Anything else (a stop, a refused wake, a resume) is as it was. */
function failedWhy(why: string): string {
  const turn = TURN.exec(why);
  if (turn === null) return why;
  return (
    (turn[1] ?? "") +
    "its last turn failed: " +
    failedCause(why.slice(turn[0].length).trimStart())
  );
}

export { failedCause, failedWhy };

// What stopped an agent that nobody chose, in a person's words (auth's causes, session/ending.ts).
import * as Ending from "./ending.ts";

/** A stop's cause for several agents at once: "their machine isn't signed in to Claude". */
export const causeOfMany = (cause: string, asleep?: boolean): string =>
  causeWords(cause, undefined, asleep)
    .replaceAll(/\bit goes on\b/g, "they go on")
    .replaceAll(/\bthe agent goes on\b/g, "the agents go on")
    .replaceAll(/\bthe agent\b/g, "the agents")
    .replaceAll(/\bits\b/g, "their")
    .replaceAll(/\bitself\b/g, "themselves")
    .replaceAll(/\bit worked\b/g, "they worked")
    .replaceAll(/\bit\b/g, "them");

/**
 * A stop's cause, lower case: "ran out of budget". `until`: when githost starts it again by itself, or null
 * where it's known that it won't; left out, the words claim neither (githost#470). `asleep`: whether its session
 * is kept, so what it lacked brings it back, or ended, so it's started again; left out, for a reader who
 * doesn't know which, the words claim neither.
 */
export function causeWords(
  cause: string,
  until?: number | null,
  asleep?: boolean,
): string {
  if (cause === "creator-left") return "the person it worked for left";
  if (cause === "limit" && until !== null) return "out of Claude usage";
  return Ending.sentence(
    Ending.isCause(cause) ? cause : "ended",
    null,
    "",
    false,
    null,
    asleep,
  );
}

/**
 * What keeps githost from waking an agent, which githost tries again by itself: "Waiting for its secrets, which githost
 * couldn't read". Capitalized, as the agent's own page has it.
 */
export function tryingWords(cause: string): string {
  const words = Ending.sentence(
    Ending.isCause(cause) ? cause : "wake-refused",
    null,
    "",
    true,
    null,
    true,
  );
  return words.charAt(0).toUpperCase() + words.slice(1);
}

/**
 * The same as sentences of their own, for a line about the agent `who` that has room for them: what stopped it, lower
 * case, then what puts that right, where the cause says ("Save a new one, and helper goes on"); null where it doesn't.
 */
export function causeAndRemedy(
  cause: string,
  until: number | null,
  asleep: boolean,
  who: string,
): { readonly why: string; readonly remedy: string | null } {
  // A list doesn't know whether it's on a computer; anywhere else, there's no githost-runner of theirs to update.
  if (cause === "no-githost")
    return {
      why: causeWords(cause, until, asleep),
      remedy: `Restart ${who}. If this happens again on a computer of yours, update githost-runner there`,
    };
  if (!Ending.isLack(cause))
    return { why: causeWords(cause, until, asleep), remedy: null };
  const { why, remedy } = Ending.lacks(cause, asleep, who);
  return { why, remedy: remedy.charAt(0).toUpperCase() + remedy.slice(1) };
}

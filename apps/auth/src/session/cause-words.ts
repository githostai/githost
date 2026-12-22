// What stopped an agent that nobody chose, in a person's words (auth's causes, session/ending.ts).
import * as Ending from "./ending.ts";

/** A stop's cause for several agents at once: "their machine isn't signed in to Claude". */
export const causeOfMany = (cause: string): string =>
  causeWords(cause)
    .replaceAll(/\bits\b/g, "their")
    .replaceAll(/\bitself\b/g, "themselves")
    .replaceAll(/\bit worked\b/g, "they worked")
    .replaceAll(/\bit\b/g, "them");

/**
 * A stop's cause, lower case: "ran out of budget". `until`: when githost starts it again by itself, or null
 * where it's known that it won't; left out, the words claim neither (githost#470).
 */
export function causeWords(cause: string, until?: number | null): string {
  if (cause === "creator-left") return "the person it worked for left";
  if (cause === "limit" && until !== null) return "out of Claude usage";
  const ending = Ending.endingOf({
    state: "ended",
    endedWhy: "",
    wakeRefused: null,
    waitsUntil: null,
    exhausted: false,
    by: null,
    cause: Ending.isCause(cause) ? cause : "ended",
  });
  return ending?.why ?? "its session ended";
}

/** The words an agent is started with: its goal's brief, and what whoever starts it says, the newest last. */

const BRIEF = "The goal's brief, from when it was set:\n\n";
const NOW = "\n\nSaid now, with this start:\n\n";

/**
 * What a start says (null: nothing), after its goal's brief. The brief is the older of the two, and may be done
 * already: read last, it passed for the newest word, and an agent told to carry on did what the brief had said to
 * begin with (githost#913).
 */
export function withBrief(
  said: string | null,
  brief: string | null,
): string | null {
  if (said === null || said.trim() === "") return brief ?? said;
  return brief === null ? said : BRIEF + brief + NOW + said;
}

/** Words that come before the brief of the same goal: a Not yet, which is about what the brief asked. */
export const briefAfter = (words: string, brief: string | null): string =>
  brief === null ? words : words + "\n\n" + BRIEF + brief;

/** What whoever started it said, of a session's `message`, for a line with room for little; the whole of any other. */
export function saidWithStart(message: string): string {
  const at = message.startsWith(BRIEF) ? message.indexOf(NOW) : -1;
  return at === -1 ? message : message.slice(at + NOW.length);
}

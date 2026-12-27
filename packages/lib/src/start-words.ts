/**
 * The words an agent is started with: its goal's brief first, and then what was said since, the newest last.
 *
 * The brief is the oldest of them, and may be done already. Read last, it passed for the newest word: an agent told to
 * carry on did what the brief had said to begin with (githost#913).
 */

const BRIEF = "The goal's brief, from when it was set";
const NOW = "\n\nSaid now, with this start:\n\n";
const SINCE = "\n\nSaid of the goal since:\n\n";
const EARLIER =
  "Said by somebody else, with an earlier start that never ran:\n\n";

/**
 * What a start says (null: nothing), after its goal's brief. `theirs`: somebody else set the goal than starts it, and
 * the brief says so.
 */
export function withBrief(
  said: string | null,
  brief: string | null,
  theirs = false,
): string | null {
  if (said === null || said.trim() === "") return brief ?? said;
  if (brief === null) return said;
  const whose = theirs ? ", in the words of whoever set it" : "";
  return BRIEF + whose + ":\n\n" + brief + NOW + said;
}

/** What an earlier start was given to say and never could, for one that somebody else starts now. */
export const withEarlierStart = (said: string): string =>
  said.startsWith(EARLIER) ? said : EARLIER + said;

/** What was said of a goal, as a Not yet, after its brief where the agent hasn't been told that (else null). */
export const afterBrief = (said: string, brief: string | null): string =>
  brief === null ? said : BRIEF + ":\n\n" + brief + SINCE + said;

/** The newest of a session's words, for a line with room for little: all of them, where there's no brief before. */
export function newestWords(message: string): string {
  if (message.startsWith(EARLIER))
    return newestWords(message.slice(EARLIER.length));
  if (!message.startsWith(BRIEF)) return message;
  for (const mark of [NOW, SINCE]) {
    const at = message.indexOf(mark);
    if (at !== -1) return message.slice(at + mark.length);
  }
  return message;
}

/**
 * The words of whoever set a session going, alone, to quote as theirs (githost/githost#1156): what they said now, without
 * a goal's brief before it. Null where the session has only what somebody else said with an earlier start.
 */
export const wordsOfStarter = (message: string): string | null =>
  message.startsWith(EARLIER) ? null : newestWords(message);

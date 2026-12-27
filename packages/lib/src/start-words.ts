/**
 * The words an agent is started with: its goal's brief first, and then what was said since, the newest last.
 *
 * The brief is the oldest of them, and may be done already. Read last, it passed for the newest word: an agent told to
 * carry on did what the brief had said to begin with (githost#913).
 */

const BRIEF = "The goal's brief, from when it was set";
const THEIRS = ", in the words of whoever set it";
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
  const whose = theirs ? THEIRS : "";
  return BRIEF + whose + ":\n\n" + brief + NOW + said;
}

/** What an earlier start was given to say and never could, for one that somebody else starts now. */
export const withEarlierStart = (said: string): string =>
  said.startsWith(EARLIER) ? said : EARLIER + said;

/**
 * What was said of a goal, as a Not yet, after its brief where the agent hasn't been told that (else null). `theirs`:
 * somebody else set the goal than says it.
 */
export const afterBrief = (
  said: string,
  brief: string | null,
  theirs = false,
): string =>
  brief === null
    ? said
    : BRIEF + (theirs ? THEIRS : "") + ":\n\n" + brief + SINCE + said;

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
 * What whoever said the newest of a message's words said themselves: without the brief before them where somebody else
 * wrote that, and the whole of it where nobody else did.
 */
export function ownWords(message: string): string {
  if (message.startsWith(EARLIER))
    return ownWords(message.slice(EARLIER.length));
  if (!message.startsWith(BRIEF + THEIRS + ":")) return message;
  // After the last mark of either kind, since a brief may have one in its own words: too little is shown, never the brief.
  const ends = [NOW, SINCE].flatMap((mark) => {
    const at = message.lastIndexOf(mark);
    return at === -1 ? [] : [at + mark.length];
  });
  return ends.length === 0 ? "" : message.slice(Math.max(...ends));
}

/**
 * The words of whoever set a session going, alone, to quote as theirs (githost/githost#1156): what they said now, without
 * a goal's brief before it, whoever wrote that. Null where the session has only what an earlier start was given to say.
 */
export const wordsOfStarter = (message: string): string | null =>
  message.startsWith(EARLIER) ? null : newestWords(ownWords(message));

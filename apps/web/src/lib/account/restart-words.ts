// What one press for several agents that hear nothing came to (needing.ts restartUnheard, githost#388), and how the page
// says it.

/** What a press for several came to, by the names people read. */
export interface Restarted {
  readonly restarting: readonly string[];
  /** Those that weren't, and why, in auth's words. */
  readonly refused: readonly { readonly name: string; readonly why: string }[];
  /** Those that take messages again since the page was opened, or that somebody else saw to: left as they are. */
  readonly fine: readonly string[];
}

const list = new Intl.ListFormat("en-US");

/** The same, said: what happened, then who was left as they are, then who wasn't restarted and why. */
export function restartedWords(r: Restarted): string {
  const parts = [
    ...(r.restarting.length === 0
      ? []
      : [
          `Restarting ${list.format(r.restarting)}. ${r.restarting.length === 1 ? "It goes" : "They go"} on with the same conversation, and ${r.restarting.length === 1 ? "reads what was sent to it" : "read what was sent to them"} meanwhile.`,
        ]),
    ...(r.fine.length === 0
      ? []
      : [
          `${list.format(r.fine)} ${r.fine.length === 1 ? "gets" : "get"} messages again, so nothing was cut off there.`,
        ]),
    ...r.refused.map((x) => `${x.name} wasn't restarted: ${x.why}.`),
  ];
  return parts.join(" ");
}

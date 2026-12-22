// What taking an agent over does to tokens, before the press and after it: every one made before then ends, on the
// agent and on those below it, unless whoever takes it over made that token. The agents below keep their own, so
// which they have isn't known here, only that any would end.

/** The most tokens named; past them, a count. */
const NAMED = 5;

/** Those of an agent's live tokens that end as `by` takes it over: all `by` didn't make, one nobody is named for included. */
export const endedBy = <T extends { readonly madeBy: number | null }>(
  tokens: readonly T[],
  by: number | null,
): readonly T[] => tokens.filter((t) => by === null || t.madeBy !== by);

/** The first few, and how many more there are. */
export function namedOf<T>(tokens: readonly T[]): {
  readonly named: readonly T[];
  readonly more: number;
} {
  const named = tokens.slice(0, NAMED);
  return { named, more: tokens.length - named.length };
}

/** Of the agents below it, after its own: "So does any token of the agent below tidy that you didn't make". */
export const belowEnd = (
  short: string,
  below: number,
  how: "so" | "any" | "ending",
): string => {
  const what = `any token of the ${below === 1 ? "agent" : "agents"} below ${short} that you didn't make`;
  if (how === "so") return `So does ${what}.`;
  const first = what.charAt(0).toUpperCase() + what.slice(1);
  return how === "any" ? `${first} ends.` : `${first} is ending too.`;
};

/** What the page says once it's taken over: its own that ended, by name, and those below that are ending. Null: nothing. */
export function endedWords(
  short: string,
  names: readonly string[],
  below: number,
): string | null {
  const { named, more } = namedOf(names);
  const own =
    names.length === 0
      ? null
      : `Ended: ${[...named, ...(more > 0 ? [`${String(more)} more`] : [])].join(", ")}.`;
  const theirs = below === 0 ? null : belowEnd(short, below, "ending");
  return own === null && theirs === null
    ? null
    : [own, theirs].filter((x) => x !== null).join(" ");
}

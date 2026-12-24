// What the merge box says once somebody has pushed after changes were asked for (githost#1038). The review still stands,
// and a rule may still hold the merge for it, but it isn't about what's there now, and the next move is the reviewer's.

/** A standing review that asks for changes. `by` is its giver as a sentence names them, "you" for the reader. */
interface Asked {
  readonly by: string;
  readonly commit: string | null;
}

export interface PushedSinceAsked {
  readonly headline: string;
  /** Whose review a rule waits for. */
  readonly waits: string;
}

/** Undefined where nobody asked for changes, or somebody asked for them at the newest commit: those still stand as said. */
export function pushedSinceAsked(
  asked: readonly Asked[],
  head: string,
): PushedSinceAsked | undefined {
  if (
    asked.length === 0 ||
    asked.some((a) => a.commit === null || a.commit === head)
  )
    return undefined;
  // The reader first, as a sentence would.
  const [one, two] = asked
    .map((a) => a.by)
    .toSorted((a, b) => Number(b === "you") - Number(a === "you"));
  if (one === undefined || asked.length > 2)
    return {
      headline: "New commits since changes were asked for",
      waits: `Merging waits for the ${String(asked.length)} who asked to review it again.`,
    };
  const names = two === undefined ? one : `${one} and ${two}`;
  return {
    headline: `New commits since ${names} asked for changes`,
    waits: `Merging waits for ${names} to review it again.`,
  };
}

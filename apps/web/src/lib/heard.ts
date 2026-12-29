// What an agent heard between its own words, as its conversation shows it (islands/Transcript.tsx): a run
// of messages folds into one row that counts them and says who they're from. Someone reads a session for
// what the agent did and said; a dozen messages from other agents in a row bury it.
import type { DeliveryPart } from "@githost/lib/transcript";

/** How many entries in a row it heard before they fold: fewer read as they are. */
const RUN = 3;

/** Whether a sender's kind (the plugin's words for it) is a person. */
export const isPerson = (who: string): boolean =>
  who === "your person" || who.startsWith("a person");

/**
 * Whether a delivery folds with others like it: never one with a person's words, which are what whoever
 * reads the conversation looks for.
 */
export const folds = (parts: readonly DeliveryPart[]): boolean =>
  !parts.some((p) => p.kind === "message" && isPerson(p.who));

/**
 * `entries`, with each run of what it heard as one group: `heard` is true for an entry that folds, null
 * for what it did between (its steps), which a run may hold but never starts or ends with, and false for
 * anything else, which ends one.
 */
export function heardRuns<T extends { readonly heard: boolean | null }>(
  entries: readonly T[],
): readonly (T | readonly T[])[] {
  const out: (T | readonly T[])[] = [];
  let i = 0;
  while (i < entries.length) {
    let end = i;
    let heard = 0;
    if (entries[i]!.heard === true)
      for (let j = i; j < entries.length && entries[j]!.heard !== false; j++)
        if (entries[j]!.heard === true) {
          end = j;
          heard++;
        }
    const run = entries.slice(i, end + 1);
    if (heard >= RUN) out.push(run);
    else out.push(...run);
    i = end + 1;
  }
  return out;
}

const few = (n: number, one: string): string =>
  n === 1 ? `1 ${one}` : `${String(n)} ${one}s`;

/** A piece of heardWords: its words, and whether they're a name, which is never broken across lines. */
export interface HeardPiece {
  readonly text: string;
  readonly name: boolean;
}

/** heardWords in pieces, each sender's name (with the comma after it) one piece. */
export function heardPieces(
  parts: readonly DeliveryPart[],
): readonly HeardPiece[] {
  const from = parts.flatMap((p) => (p.kind === "message" ? [p.from] : []));
  const notices = parts.length - from.length;
  const all = [...new Set(from.map((l) => l.slice(l.indexOf("/") + 1)))];
  const shown = all.length > 4 ? all.slice(0, 3) : all;
  const rest = all.length - shown.length;
  const out: HeardPiece[] = [];
  const say = (text: string): void => {
    out.push({ text, name: false });
  };
  if (from.length > 0) {
    say(`${few(from.length, "message")} from `);
    shown.forEach((n, i) => {
      const next = i + 1 < shown.length;
      const and = next && i + 2 === shown.length && rest === 0;
      out.push({ text: n + (next && !and ? "," : ""), name: true });
      if (next) say(and ? " and " : " ");
    });
    if (rest > 0) say(` and ${String(rest)} others`);
  }
  if (from.length > 0 && notices > 0) say(", and ");
  if (notices > 0) say(`${few(notices, "notice")} from githost`);
  return out;
}

/** "5 messages from lead, keys and 2 others, and 3 notices from githost". */
export const heardWords = (parts: readonly DeliveryPart[]): string =>
  heardPieces(parts)
    .map((p) => p.text)
    .join("");

/** Whether words run well past the lines a folded message shows, so folding it saves some. */
export const isLong = (text: string): boolean =>
  text.length > 900 || text.split("\n").length > 14;

// What an agent heard between its own words, as its conversation shows it (islands/Transcript.tsx): a run
// of messages folds into one row that counts them and says who they're from. Someone reads a session for
// what the agent did and said; a dozen messages from other agents in a row bury it.
import type { DeliveryPart } from "./transcript.ts";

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

/** "5 messages from lead, keys and 2 others, and 3 notices from githost". */
export function heardWords(parts: readonly DeliveryPart[]): string {
  const from = parts.flatMap((p) => (p.kind === "message" ? [p.from] : []));
  const notices = parts.length - from.length;
  const all = [...new Set(from.map((l) => l.slice(l.indexOf("/") + 1)))];
  const named = all.length > 4 ? all.slice(0, 3) : all;
  const rest = all.length - named.length;
  const last = rest > 0 ? `${String(rest)} others` : named.pop();
  const senders =
    named.length > 0 ? `${named.join(", ")} and ${last ?? ""}` : (last ?? "");
  return [
    ...(from.length > 0
      ? [`${few(from.length, "message")} from ${senders}`]
      : []),
    ...(notices > 0 ? [`${few(notices, "notice")} from githost`] : []),
  ].join(", and ");
}

/** Whether words run well past the lines a folded message shows, so folding it saves some. */
export const isLong = (text: string): boolean =>
  text.length > 900 || text.split("\n").length > 14;

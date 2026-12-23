// What an agent said back to the messages written to it (githost#874), under each of them on its pages. An
// agent answers where it reads, in its session, and auth keeps where in the conversation it did (GET /answers).
import * as Session from "@githost/auth/session";

type Answer = Session.Answers["answers"][number];
type Words = NonNullable<Answer["first"]>;

/** A message to it, as its pages have it. */
export interface Asked {
  readonly id: string;
  readonly fromId: number;
  /** An agent wrote it: only a person's are answered this way. */
  readonly byAgent: boolean;
  readonly heard: {
    readonly at: number;
    readonly session: string | null;
    /** The delivery that brought it into the session; null where that wasn't kept. */
    readonly delivery: string | null;
  } | null;
}

/** What goes under a message it read. */
export type Under =
  /** What it said, first to last. */
  | {
      readonly kind: "said";
      readonly session: string;
      readonly words: readonly Words[];
    }
  /** Its answer is under a newer message of theirs, `by`, that it took in with this one or right after. */
  | { readonly kind: "with"; readonly by: string }
  /** It has said nothing yet, and is still in the turn that read the message. */
  | { readonly kind: "working"; readonly session: string }
  /** That turn is over, and it said nothing in it. */
  | { readonly kind: "silent"; readonly session: string };

/** Most messages asked about at once, the newest (auth's own limit). */
export const ANSWERS_ASKED = Session.MAX_ANSWERS;

/** How long after a turn its last lines may still be on their way: its answer is asked for once more within it. */
export const SETTLES_MS = 30_000;

/** How long after a message is read the first of its conversation may take to come here: a page may be read before any has. */
export const ARRIVES_MS = 300_000;

/** Two messages read within this of each other, the first with a turn of its own and no words in it, were taken in one after the other. */
const TOGETHER_MS = 60_000;

const keyOf = (session: string, delivery: string): string =>
  `${session}.${delivery}`;

/** A message's place in what's asked, or null for one nothing can be asked about. */
const askedKey = (m: Asked): string | null =>
  m.byAgent ||
  m.heard === null ||
  m.heard.session === null ||
  m.heard.delivery === null
    ? null
    : keyOf(m.heard.session, m.heard.delivery);

/** What to ask auth about these messages, newest first; empty for nothing to ask. */
export function toAsk(messages: readonly Asked[]): readonly string[] {
  const keys = messages.flatMap((m) => askedKey(m) ?? []);
  return [...new Set(keys)].slice(0, ANSWERS_ASKED);
}

/**
 * What goes under each of these messages, newest first, by its id. Somebody's messages that share words have
 * them once, under the last; two people's have them each. One with no entry says only that it was read.
 */
export function answersUnder(
  messages: readonly Asked[],
  answers: readonly Answer[],
): ReadonlyMap<string, Under> {
  const byKey = new Map(answers.map((a) => [keyOf(a.session, a.delivery), a]));
  const under = new Map<string, Under>();
  const shown = new Set<string>();
  /** The message after this one, by whose it is and the session they were read in, and when that was. */
  const newer = new Map<string, { readonly id: string; readonly at: number }>();
  for (const m of messages) {
    const key = askedKey(m);
    const a = key === null ? undefined : byKey.get(key);
    if (a === undefined) continue;
    const { session } = a;
    const at = m.heard?.at ?? 0;
    const once = (what: string): boolean => {
      const mark = `${String(m.fromId)} ${session} ${what}`;
      if (shown.has(mark)) return false;
      shown.add(mark);
      return true;
    };
    const said = [a.first, a.last].filter((w) => w !== undefined);
    const words = said.filter((w) => once(String(w.from)));
    const theirs = `${String(m.fromId)} ${session}`;
    const after = newer.get(theirs);
    if (words.length > 0) under.set(m.id, { kind: "said", session, words });
    else if (
      after === undefined ||
      (said.length === 0 && a.over && after.at - at > TOGETHER_MS)
    )
      under.set(m.id, { kind: a.over ? "silent" : "working", session });
    else {
      // With no words of its own, its answer is the next one's, wherever that is.
      const next = under.get(after.id);
      const by = next?.kind === "with" ? next.by : after.id;
      if (under.get(by)?.kind === "said") under.set(m.id, { kind: "with", by });
    }
    newer.set(theirs, { id: m.id, at });
  }
  return under;
}

/** What an open page asks about again, and what it had of them: `stamp` differs once there's more. */
export interface Unsettled {
  readonly of: readonly string[];
  readonly stamp: string;
}

/** Those of these messages whose turn goes on, or whose turn's first or last lines may still be coming. */
export function unsettled(
  messages: readonly Asked[],
  answers: readonly Answer[],
  now: number,
): Unsettled {
  const byKey = new Map(answers.map((a) => [keyOf(a.session, a.delivery), a]));
  const readAt = new Map(
    messages.map((m) => [askedKey(m), m.heard?.at ?? 0] as const),
  );
  const of = toAsk(messages).filter((key) => {
    const a = byKey.get(key);
    if (a === undefined) return now - (readAt.get(key) ?? 0) < ARRIVES_MS;
    const last = a.last ?? a.first;
    // Nothing said, and nothing to say when: until the page is next read whole.
    return (
      !a.over ||
      last === undefined ||
      last.at === null ||
      now - last.at < SETTLES_MS
    );
  });
  return { of, stamp: answersStamp(of.flatMap((key) => byKey.get(key) ?? [])) };
}

/** What of these answers an open page compares: it changes when words come, and when a turn ends. */
export const answersStamp = (answers: readonly Answer[]): string =>
  answers
    .map((a) =>
      [a.delivery, a.first?.from, a.last?.from, a.over ? 1 : 0]
        .map((x) => x ?? "")
        .join("."),
    )
    .toSorted()
    .join(",");

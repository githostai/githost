// The last thing an agent said in its session, on its own page once it has stopped (githost#157). It says there why it
// stopped, and its status may be from long before that.
import type { AgentSession } from "../sessions";
import { restingSince } from "./agent-state.ts";
import { SETTLES_MS, type Under } from "./answers.ts";

interface Words {
  /** All of it, or how it begins where it's `cut`: `end` is then how it ends. */
  readonly text: string;
  readonly cut: boolean;
  readonly end?: string | undefined;
  readonly at: number | null;
  /** Where its line starts in the conversation. */
  readonly from: number;
}

export interface LastWords extends Words {
  readonly session: string;
  /** When githost asked for its status or about its goal, after these words; absent where it hasn't since. */
  readonly remindedAt?: number | undefined;
  /** What it then said to githost about its goal. */
  readonly reply?: Words | undefined;
}

/** Since when it has done nothing in this session; null while it's at work there, or on its way up or down. */
export function stoppedSince(
  s:
    | Pick<AgentSession, "state" | "since" | "usage" | "endedAt" | "asking">
    | undefined,
): number | null {
  if (s === undefined) return null;
  if (s.state === "ended") return s.endedAt;
  // With a question open there, it's in the middle of something.
  if (s.asking !== null) return null;
  if (s.state !== "asleep") return restingSince(s);
  const idle =
    s.usage?.activity === "idle" ? (s.usage.activitySince ?? s.since) : s.since;
  return Math.min(idle, s.since);
}

/**
 * Whether a status is newer than the words and said of its own accord, so that it's what the agent said last. One it
 * said only when githost then asked for it isn't: the two are one ending, told twice, and the words are the ones
 * written for a person (githost#1032).
 */
export const outdone = (
  words: { readonly at: number; readonly remindedAt?: number | undefined },
  status: { readonly at: number } | null,
): boolean =>
  status !== null &&
  status.at >= words.at &&
  (words.remindedAt === undefined || status.at < words.remindedAt);

/**
 * Its last words, where they tell its reader something: it has stopped, and its status hasn't outdone them. Null also
 * for a reader who may not read its conversation, and nothing says so.
 */
export function wordsToShow(
  words: LastWords | undefined,
  stopped: number | null,
  status: { readonly at: number } | null,
): LastWords | null {
  if (words === undefined || words.at === null || stopped === null) return null;
  return outdone({ ...words, at: words.at }, status) ? null : words;
}

/** Whether these words are what's drawn under a message: they're then said there, and not a second time. */
export const saidUnder = (words: LastWords, u: Under | undefined): boolean =>
  u?.kind === "said" &&
  u.session === words.session &&
  u.words.some((w) => w.from === words.from);

/** When a page drawn just as it stopped reads itself again: its last lines may take that long to come. */
export const settledBy = (stopped: number | null, now: number): number | null =>
  stopped !== null && now < stopped + SETTLES_MS
    ? stopped + SETTLES_MS + 5_000
    : null;

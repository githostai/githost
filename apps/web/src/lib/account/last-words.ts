// The last thing an agent said in its session, on its own page once it has stopped (githost#157). It says there why it
// stopped, and its status may be from long before that.
import type { AgentSession } from "../sessions";
import { restingSince } from "./agent-state.ts";
import { SETTLES_MS, type Under } from "./answers.ts";

export interface LastWords {
  readonly session: string;
  /** Its beginning; `cut` where the session has more. */
  readonly text: string;
  readonly cut: boolean;
  readonly at: number | null;
  /** Where its line starts in the conversation. */
  readonly from: number;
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
 * Its last words, where they tell its reader something: it has stopped, they're newer than its status, and they aren't
 * under a message on the page already. Null also for a reader who may not read its conversation, and nothing says so.
 */
export function wordsToShow(
  words: LastWords | undefined,
  stopped: number | null,
  status: { readonly at: number } | null,
  under: ReadonlyMap<string, Under>,
): LastWords | null {
  if (words === undefined || words.at === null || stopped === null) return null;
  if (status !== null && status.at >= words.at) return null;
  for (const u of under.values())
    if (
      u.kind === "said" &&
      u.session === words.session &&
      u.words.some((w) => w.from === words.from)
    )
      return null;
  return shortened(words);
}

/** The most of them its page shows: why it stopped is said first, and the rest is one press away. */
const SHOWN = 500;

/** Their beginning, up to the end of a line where there's one, else of a word. */
function shortened(words: LastWords): LastWords {
  const { text } = words;
  if (text.length <= SHOWN) return words;
  const most = text.slice(0, SHOWN);
  const line = most.lastIndexOf("\n");
  const end = line >= SHOWN / 4 ? line : most.lastIndexOf(" ");
  return {
    ...words,
    text: most.slice(0, end > 0 ? end : SHOWN).trimEnd(),
    cut: true,
  };
}

/** When a page drawn just as it stopped reads itself again: its last lines may take that long to come. */
export const settledBy = (stopped: number | null, now: number): number | null =>
  stopped !== null && now < stopped + SETTLES_MS
    ? stopped + SETTLES_MS + 5_000
    : null;

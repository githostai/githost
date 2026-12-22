// Part of githost that doesn't answer (githost#787): now and then the storage under one repository or
// account stops for a few minutes. Nothing is lost and the rest works, so a page being opened gives up
// on a call that hasn't begun its answer (lib/services/timed.ts), and says so calmly, opening by itself
// once it can (pages/500.astro).

/**
 * How long a page being opened waits for a call to begin its answer. Measured on githost.ai over five days
 * (githost#787): of 28,000 reads of a record, one took over 3 s, 4.1 s, and 99.9% came within a second.
 */
export const ANSWER_WITHIN_MS = 4_000;

/**
 * The same for code, which a Container may have to work out: a commit's page has taken 20 s and come. How a
 * fork stands beside its parent is code too: the Repo compares the two branches.
 */
export const CODE_WITHIN_MS = 30_000;
const isCode = (path: string): boolean =>
  path.startsWith("/code/") || path.startsWith("/forks/upstream");

/**
 * How long a post that's made once however often it's sent (lib/sent.ts) waits for each call. Longer than a page
 * does, since giving up on one that would have come leaves its sender not knowing.
 */
export const sendWithin = (path: string): number =>
  path.startsWith("/code/") ? CODE_WITHIN_MS : 10_000;

/** The header's unread dot waits less: every page would wait for it, and without it there's only no dot. */
export const DOT_WITHIN_MS = 2_000;

/** How long the call to `path` is waited for. */
export const answerWithin = (path: string): number =>
  isCode(path) ? CODE_WITHIN_MS : ANSWER_WITHIN_MS;

/** How long the others are given to say whether its reader may know what's silent (lib/unanswered-reader.ts), or whether it's public. */
export const KNOWN_WITHIN_MS = 2_000;

/** Seconds until such a page asks again, the first time. */
export const UNANSWERED_RELOAD_S = 15;

/** How long an open one waits after it has asked `asked` times: half as long again each time, to two minutes. */
export const againIn = (asked: number): number =>
  Math.min(120, UNANSWERED_RELOAD_S * 1.5 ** asked) * 1000;

/**
 * Whether `e` is a call that never got its answer: lib's 503 `unavailable` (domain-fetch.ts), from here or
 * passed on by the Worker that met it. Read from its fields, not `instanceof`, as isChangeover is.
 */
export function isUnanswered(e: unknown): boolean {
  if (typeof e !== "object" || e === null) return false;
  const { status, type } = e as Partial<Record<"status" | "type", unknown>>;
  return status === 503 && type === "unavailable";
}

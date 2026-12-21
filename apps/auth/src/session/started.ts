// What a session between turns still has running that it started, as its plugin counted it at the turn's end
// (githost#470): how many, of which kind, and since when. Never what a task is called or runs: those are the
// conversation's words, which only the transcript's own readers may see.

/** A command in the background, a helper (a subagent), or something it's watching. */
type StartedKind = "command" | "helper" | "watch";

interface Started {
  readonly count: number;
  /** What they all are; absent when they differ, or are of a kind githost has no word for. */
  readonly kind?: StartedKind | undefined;
  /** When it began, for one alone whose start its plugin saw, ms since the epoch. */
  readonly since?: number | undefined;
}

const KINDS: readonly unknown[] = [
  "command",
  "helper",
  "watch",
] satisfies readonly StartedKind[];

const isKind = (v: unknown): v is StartedKind => KINDS.includes(v);

const ms = (v: unknown): number | undefined =>
  typeof v === "number" && Number.isSafeInteger(v) && v >= 0 ? v : undefined;

/** A time as REST and MCP take it, ISO 8601. */
const isoMs = (v: unknown): number | undefined =>
  typeof v === "string" ? ms(Date.parse(v)) : undefined;

/**
 * What `v` says, its time read by `timeOf`; undefined when it isn't that. A kind githost doesn't know is left
 * out rather than refused: the report it comes in carries what the turn spent.
 */
function parseStarted(
  v: unknown,
  timeOf: (v: unknown) => number | undefined = ms,
): Started | undefined {
  if (typeof v !== "object" || v === null) return undefined;
  const count = ms(Reflect.get(v, "count"));
  const kind: unknown = Reflect.get(v, "kind");
  const at: unknown = Reflect.get(v, "since");
  if (count === undefined || count === 0) return undefined;
  const since = at === undefined ? undefined : timeOf(at);
  if (at !== undefined && since === undefined) return undefined;
  // One order, so the same said twice is the same text in its row.
  return {
    count,
    ...(isKind(kind) ? { kind } : {}),
    ...(since === undefined ? {} : { since }),
  };
}

const STARTED_IS =
  'started is {count, kind?: "command" | "helper" | "watch", since?}, or absent';

export type { Started, StartedKind as Kind };

export { parseStarted as parse, isoMs, STARTED_IS as IS };

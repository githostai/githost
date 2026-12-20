// What this Inbox has handed to a session and not heard back about, so the next take or offer leaves
// it out for a while. Never a row: a take and an offer write nothing. It's kept in the object's memory
// and on every open channel's attachment, which outlives a hibernation. An acknowledgment doesn't need
// it, since a delivery's id names its lines (slots-ops.ts deliveryIdOf); where it's gone, the worst is
// that the lines are offered again early.
//
// An attachment holds at most 16 KB, so it keeps only which lines. Memory also keeps what each said: by
// it an acknowledgment hears what the delivery said, when the line has come to say more since.
import { isInt, isObject, isStr } from "../../tenant/tenant-parse.ts";
import type * as Ctx from "../inbox-context.ts";
import type * as SlotsSql from "./slots-sql.ts";

interface HandedLine {
  readonly key: string;
  /** The ring it was handed at. */
  readonly fired: string;
  /** Offered again from then on. */
  readonly until: number;
  /** When it was first handed at this ring: each offer again keeps it (wake-ops.ts unheard). */
  readonly since: number;
  /** The agent was said to hear it not (wake-ops.ts): its acknowledgment owes auth a "took". */
  readonly told?: true;
  /**
   * What it said; undefined once only an attachment remembers. `id` is its hash as the delivery's id has
   * it (slots-ops.ts saidId), which stays when an edit of its words changes the facets here.
   */
  readonly said:
    | { readonly id: string; readonly facets: SlotsSql.Held }
    | undefined;
}

/** The most lines remembered: one past its time can still be acknowledged by what it said. */
const LINES_MAX = 200;
/** The most characters of them an attachment takes, within the platform's 16,384 bytes with its scope beside. */
const ATTACHED_MAX = 4 * 1024;

function attachedOf(v: unknown): HandedLine[] {
  if (!Array.isArray(v)) return [];
  return v.flatMap((l: unknown) => {
    if (!isObject(l)) return [];
    const { key, fired, until, since, told } = l;
    return isStr(key) && isStr(fired) && isInt(until)
      ? [
          {
            key,
            fired,
            until,
            // Attached before `since` was kept: counted from when it's held until, which is later.
            since: isInt(since) ? since : until,
            ...(told === true ? { told: true as const } : {}),
            said: undefined,
          },
        ]
      : [];
  });
}

/** What's handed out, newest first. After an eviction, as the open channels' attachments have it. */
function lines(context: Ctx.Context): readonly HandedLine[] {
  if (context.handed === undefined) {
    const byKey = new Map<string, HandedLine>();
    for (const ws of context.state.getWebSockets()) {
      const attached: unknown = ws.deserializeAttachment();
      if (isObject(attached))
        for (const l of attachedOf(attached.handed)) byKey.set(l.key, l);
    }
    context.handed = [...byKey.values()].toSorted((a, b) => b.until - a.until);
  }
  return context.handed;
}

/**
 * As an attachment keeps it: the newest that fit, those said unheard first, since forgetting one
 * would leave auth's unheard mark with no acknowledgment to clear it.
 */
function toAttach(context: Ctx.Context): unknown[] {
  const kept: unknown[] = [];
  let size = 0;
  const all = lines(context);
  for (const { key, fired, until, since, told } of [
    ...all.filter((l) => l.told === true),
    ...all.filter((l) => l.told !== true),
  ]) {
    const line = { key, fired, until, since, ...(told ? { told } : {}) };
    size += JSON.stringify(line).length;
    if (size > ATTACHED_MAX) break;
    kept.push(line);
  }
  return kept;
}

function write(context: Ctx.Context, handed: readonly HandedLine[]): void {
  context.handed = handed.slice(0, LINES_MAX);
  const attached = toAttach(context);
  for (const ws of context.state.getWebSockets()) {
    const was: unknown = ws.deserializeAttachment();
    if (isObject(was)) ws.serializeAttachment({ ...was, handed: attached });
  }
}

/**
 * The lines `keys` are in nobody's hands: acknowledged, or to be offered again. Whether one of them
 * had been said unheard.
 */
function drop(context: Ctx.Context, keys: ReadonlySet<string>): boolean {
  const was = lines(context);
  const left = was.filter((l) => !keys.has(l.key));
  if (left.length < was.length) write(context, left);
  return was.some((l) => keys.has(l.key) && l.told === true);
}

/**
 * A delivery went out with these lines, whichever held them before. One handed again at the same
 * ring keeps when it was first handed, and whether it was said unheard. Whether any is new.
 */
function add(context: Ctx.Context, handed: readonly HandedLine[]): boolean {
  const was = new Map(lines(context).map((l) => [l.key, l]));
  let fresh = false;
  const kept = handed.map((l): HandedLine => {
    const before = was.get(l.key);
    if (before?.fired !== l.fired) {
      fresh = true;
      return l;
    }
    return {
      ...l,
      since: before.since,
      ...(before.told ? { told: before.told } : {}),
    };
  });
  const keys = new Set(handed.map((l) => l.key));
  write(context, [
    ...kept,
    ...[...was.values()].filter((l) => !keys.has(l.key)),
  ]);
  return fresh;
}

/** The lines handed before `before` and never said unheard: now they are. Whether any was. */
function tell(context: Ctx.Context, before: number): boolean {
  const was = lines(context);
  if (!was.some((l) => l.since <= before && l.told === undefined)) return false;
  write(
    context,
    was.map((l) =>
      l.since <= before && l.told === undefined ? { ...l, told: true } : l,
    ),
  );
  return true;
}

/** When the oldest line not yet said unheard was first handed; undefined with none. */
function oldestUntold(context: Ctx.Context): number | undefined {
  const since = lines(context).flatMap((l) =>
    l.told === undefined ? [l.since] : [],
  );
  return since.length === 0 ? undefined : Math.min(...since);
}

/** The session slept: what it was handed is offered again. Its channels are closed by the caller. */
function clear(context: Ctx.Context): void {
  context.handed = [];
}

/** A line at a ring: what the ready reads leave out, and what a delivery's id is of. */
const nameOf = (l: { readonly key: string; readonly fired: string }): string =>
  l.key + "\t" + l.fired;

/** The lines a session holds at `t`, by name. */
const names = (context: Ctx.Context, t: number): readonly string[] =>
  lines(context).flatMap((l) => (l.until > t ? [nameOf(l)] : []));

/** What a delivery still held said of `key`, for an edit to change in place. */
const saidOf = (context: Ctx.Context, key: string): readonly SlotsSql.Held[] =>
  lines(context).flatMap((l) =>
    l.key === key && l.said !== undefined ? [l.said.facets] : [],
  );

export type { HandedLine as Line };
export {
  add,
  clear,
  drop,
  lines,
  nameOf,
  names,
  oldestUntold,
  saidOf,
  tell,
  toAttach,
};

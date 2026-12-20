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
    const { key, fired, until } = l;
    return isStr(key) && isStr(fired) && isInt(until)
      ? [{ key, fired, until, said: undefined }]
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

/** As an attachment keeps it: the newest that fit. */
function toAttach(context: Ctx.Context): unknown[] {
  const kept: unknown[] = [];
  let size = 0;
  for (const { key, fired, until } of lines(context)) {
    size += JSON.stringify({ key, fired, until }).length;
    if (size > ATTACHED_MAX) break;
    kept.push({ key, fired, until });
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

/** The lines `keys` are in nobody's hands: acknowledged, or to be offered again. */
function drop(context: Ctx.Context, keys: ReadonlySet<string>): void {
  const was = lines(context);
  const left = was.filter((l) => !keys.has(l.key));
  if (left.length < was.length) write(context, left);
}

/** A delivery went out with these lines, whichever held them before. */
function add(context: Ctx.Context, handed: readonly HandedLine[]): void {
  const keys = new Set(handed.map((l) => l.key));
  write(context, [
    ...handed,
    ...lines(context).filter((l) => !keys.has(l.key)),
  ]);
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
export { add, clear, drop, lines, nameOf, names, saidOf, toAttach };

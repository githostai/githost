// What this Inbox has handed to a session and not heard back about: each delivery's lines, and when
// they're offered again. Never a row, so a take and an offer write nothing. It's kept in the object's
// memory and on every open channel's attachment, which outlives hibernation; a poll's channel opens
// within a second or two of the take before it, so one of the two nearly always holds it. Where both
// went (a deploy, a crash), the lines are offered again at once: under the same id when nothing has
// changed, which a session that holds them already only acknowledges.
//
// An attachment holds at most 16 KB, so it keeps what each line said as a hash (slots-ops.ts tokenOf),
// and memory keeps the facets: by them an acknowledgment hears what the delivery said and no more.
import { isInt, isObject, isStr } from "../../tenant/tenant-parse.ts";
import type * as Ctx from "../inbox-context.ts";
import type * as SlotsSql from "./slots-sql.ts";

interface HandedLine {
  readonly key: string;
  /** The ring it was handed at. */
  readonly fired: string;
  /** What it said, hashed. */
  readonly token: string;
  /** What it said; undefined once only an attachment remembers. An edit of its words changes it here. */
  readonly said: SlotsSql.Held | undefined;
}

interface Handed {
  readonly id: string;
  /** Offered again from then on. */
  readonly until: number;
  readonly lines: readonly HandedLine[];
}

/** The most deliveries remembered: one past its time can still be acknowledged. */
const HANDED_MAX = 20;
/** The most bytes of them an attachment takes, within the platform's 16,384 with its scope beside. */
const ATTACHED_MAX = 8 * 1024;

function attachedOf(v: unknown): Handed[] {
  if (!Array.isArray(v)) return [];
  return v.flatMap((h: unknown) => {
    if (!isObject(h)) return [];
    const { id, until, lines } = h;
    if (!isStr(id) || !isInt(until) || !Array.isArray(lines)) return [];
    return [
      {
        id,
        until,
        lines: lines.flatMap((l: unknown) => {
          if (!isObject(l)) return [];
          const { key, fired, token } = l;
          return isStr(key) && isStr(fired) && isStr(token)
            ? [{ key, fired, token, said: undefined }]
            : [];
        }),
      },
    ];
  });
}

/** What's handed out, newest first. After an eviction, as the open channels' attachments have it. */
function all(context: Ctx.Context): readonly Handed[] {
  if (context.handed === undefined) {
    const byId = new Map<string, Handed>();
    for (const ws of context.state.getWebSockets()) {
      const attached: unknown = ws.deserializeAttachment();
      if (isObject(attached))
        for (const h of attachedOf(attached.handed)) byId.set(h.id, h);
    }
    context.handed = [...byId.values()].toSorted((a, b) => b.until - a.until);
  }
  return context.handed;
}

/** As an attachment keeps it: the newest that fit. */
function toAttach(context: Ctx.Context): unknown[] {
  const kept: unknown[] = [];
  let size = 0;
  for (const h of all(context)) {
    const plain = {
      id: h.id,
      until: h.until,
      lines: h.lines.map(({ key, fired, token }) => ({ key, fired, token })),
    };
    size += JSON.stringify(plain).length;
    if (size > ATTACHED_MAX) break;
    kept.push(plain);
  }
  return kept;
}

function write(context: Ctx.Context, handed: readonly Handed[]): void {
  context.handed = handed.slice(0, HANDED_MAX);
  const attached = toAttach(context);
  for (const ws of context.state.getWebSockets()) {
    const was: unknown = ws.deserializeAttachment();
    if (isObject(was)) ws.serializeAttachment({ ...was, handed: attached });
  }
}

/** A delivery went out: its lines are this one's now, whichever held them before. */
function add(context: Ctx.Context, h: Handed): void {
  const keys = new Set(h.lines.map((l) => l.key));
  write(context, [
    h,
    ...all(context).flatMap((o) => {
      const lines = o.lines.filter((l) => !keys.has(l.key));
      return o.id === h.id || lines.length === 0 ? [] : [{ ...o, lines }];
    }),
  ]);
}

const get = (context: Ctx.Context, id: string): Handed | undefined =>
  all(context).find((h) => h.id === id);

/** It was acknowledged. */
function remove(context: Ctx.Context, id: string): void {
  write(
    context,
    all(context).filter((h) => h.id !== id),
  );
}

/** The session slept: what it was handed is offered again. Its channels are closed by the caller. */
function clear(context: Ctx.Context): void {
  context.handed = [];
}

/** A line at a ring, as the ready reads leave it out. */
const nameOf = (l: { readonly key: string; readonly fired: string }): string =>
  l.key + "\t" + l.fired;

/** The lines a session holds at `t`, by name. */
const names = (context: Ctx.Context, t: number): readonly string[] =>
  all(context).flatMap((h) => (h.until > t ? h.lines.map(nameOf) : []));

/** What the deliveries holding `key` said of it, for an edit to change in place. */
const saidOf = (context: Ctx.Context, key: string): readonly SlotsSql.Held[] =>
  all(context).flatMap((h) =>
    h.lines.flatMap((l) =>
      l.key === key && l.said !== undefined ? [l.said] : [],
    ),
  );

export type { Handed, HandedLine };
export { add, clear, get, names, remove, saidOf, toAttach };

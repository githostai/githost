// The Inbox's timeline aspect's tables (migrations/timeline-out): the outbox of messages waiting to be
// kept at their agents' homes, and of when the agent heard one.
import type { SqlStorage } from "@cloudflare/workers-types";
import type { Migration } from "@githost/lib/migrate";
import migration0001 from "../../../migrations/timeline-out/0001-timeline-out.sql";
import migration0002 from "../../../migrations/timeline-out/0002-one-key.sql";
import type * as Timeline from "../../tenant/timeline/timeline.ts";
import { isObject } from "../../tenant/tenant-parse.ts";

const timelineMigrations: readonly Migration[] = [
  {
    aspect: "timeline-out",
    version: 1,
    name: "timeline-out",
    sql: migration0001,
  },
  { aspect: "timeline-out", version: 2, name: "one-key", sql: migration0002 },
];

/** A row's body: a message to keep, or that the agent heard one. */
type Out =
  | { readonly kind: "message"; readonly recorded: Timeline.Recorded }
  | { readonly kind: "heard"; readonly heard: Timeline.Heard };

function insertOut(sql: SqlStorage, homeId: number, out: Out): void {
  sql.exec(
    "INSERT INTO timeline_out (home_id, body) VALUES (?, ?)",
    homeId,
    JSON.stringify(
      out.kind === "message" ? out.recorded : { heard: out.heard },
    ),
  );
}

/** A heard row's body as hear() wrote it. */
function heardOf(v: unknown): Timeline.Heard | undefined {
  if (!isObject(v)) return undefined;
  const { id, accountId, at, session, delivery, again } = v;
  if (
    typeof id !== "string" ||
    !isInt(accountId) ||
    !isInt(at) ||
    (session !== null && typeof session !== "string")
  )
    return undefined;
  return {
    id,
    accountId,
    at,
    session,
    ...(typeof delivery === "string" ? { delivery } : {}),
    ...(again === true ? { again } : {}),
  };
}

/** A row's body; undefined for one that isn't either, which send() deletes unsent. */
function outOf(v: unknown): Out | undefined {
  if (isObject(v) && "heard" in v) {
    const heard = heardOf(v.heard);
    return heard === undefined ? undefined : { kind: "heard", heard };
  }
  const recorded = recordedOf(v);
  return recorded === undefined ? undefined : { kind: "message", recorded };
}

const isKind = (v: unknown): v is Timeline.AccountKind =>
  v === "user" || v === "agent";
const isInt = (v: unknown): v is number => Number.isSafeInteger(v);

/** A row's body as keep() wrote it; undefined for one that isn't, which send() deletes unsent. */
function recordedOf(v: unknown): Timeline.Recorded | undefined {
  if (!isObject(v)) return undefined;
  const {
    id,
    at,
    accountId,
    direction,
    fromId,
    fromKind,
    toId,
    toKind,
    text,
    session,
    via,
    steering,
    asks,
    answers,
    covers,
  } = v;
  if (
    typeof id !== "string" ||
    !isInt(at) ||
    !isInt(accountId) ||
    (direction !== "sent" && direction !== "received") ||
    !isInt(fromId) ||
    !isKind(fromKind) ||
    !isInt(toId) ||
    !isKind(toKind) ||
    typeof text !== "string" ||
    (session !== null && typeof session !== "string") ||
    (via !== null && typeof via !== "string") ||
    typeof steering !== "boolean"
  )
    return undefined;
  return {
    id,
    at,
    accountId,
    direction,
    fromId,
    fromKind,
    toId,
    toKind,
    text,
    session,
    via: via === "" ? null : via,
    steering,
    ...(typeof asks === "boolean" ? { asks } : {}),
    ...(typeof answers === "string" ? { answers } : {}),
    ...(isInt(covers) ? { covers } : {}),
  };
}

/** The oldest waiting row's home, and those of the `limit` oldest rows that are that home's, oldest first. */
function selectBatch(
  sql: SqlStorage,
  limit: number,
): {
  readonly homeId: number;
  readonly rows: readonly {
    readonly seq: number;
    /** Undefined for a row that isn't one keep() or hear() wrote: deleted unsent. */
    readonly out: Out | undefined;
  }[];
  /** Whether others may wait after these. */
  readonly more: boolean;
} | null {
  const oldest = sql
    .exec<{
      readonly seq: number;
      readonly homeId: number;
      readonly body: string;
    }>(
      "SELECT seq, home_id AS homeId, body FROM timeline_out WHERE seq > 0 ORDER BY seq LIMIT ?",
      limit,
    )
    .toArray();
  const first = oldest[0];
  if (first === undefined) return null;
  const rows = oldest
    .filter((r) => r.homeId === first.homeId)
    .map((r) => ({ seq: r.seq, out: outOf(JSON.parse(r.body)) }));
  return {
    homeId: first.homeId,
    rows,
    more: oldest.length === limit || rows.length < oldest.length,
  };
}

/** Rows the home has answered for. */
function deleteOut(sql: SqlStorage, seqs: readonly number[]): void {
  sql.exec(
    "DELETE FROM timeline_out WHERE seq IN (SELECT value FROM json_each(?))",
    JSON.stringify(seqs),
  );
}

export type { Out };
export { deleteOut, insertOut, selectBatch, timelineMigrations as migrations };

// A rescan of an agent's stored transcripts for githost credentials, with the scanner as it is now
// (transcript-leaks.ts): what's found in the bytes already stored is answered as an append's would
// be. The agent's chain's credentials are redacted in the stored bytes, anyone else's are ended at
// their account, and one split across two parts is ended whoever's it is.
//
// A site administrator starts it, through api (POST /transcripts/rescan, and reads where it stands
// with GET); then it runs on the
// Account's queue a part a message (transcript/rescan), so a step never races a merge, the whole
// transcript's assembly or retention, which run there too, one message at a time. Its cursor is a
// byte offset in a session, so it holds across a merge that changes the parts under it.
//
// A step: the part holding the cursor's byte (or the first after it, or the next session's first),
// read whole from R2 (1), scanned with the tail the cursor keeps. Credentials found are answered
// first (TranscriptLeaks.answerLeaks: at most MAX_REVOKE_NOW calls, and 1 to deliver the agent's
// narrowed grant), so a step that dies after its ends and before its redaction finds them again.
// Then, when anything was found, the part's bytes with every secret written over (the same length,
// at the same offsets) go to a new object (1 put). The part's row takes the new key only if it still
// holds the old one, the old key goes to the gone list (deleted from R2 after GONE_GRACE_MS, so a
// read that found it still reads it), and the session's whole transcript, assembled from the old
// bytes, is let go. The cursor moves past the part, and the next step is queued.
//
// Each step also records whose credentials, and of what kind, it found outside the agent's chain
// (TranscriptRescanHolder): those it ends, and those already written over with `*`, whose kind letter
// and account the stored bytes keep. At most HOLDERS_PAGE new pairs a step; past them it counts
// (holdersPast). A rescan started again lets go of the last one's, a page a step, before its first.
//
// Nothing is logged of a credential but its account and where it was (answerLeaks); a step logs its
// account, session and offset only.
import { HttpError } from "@githost/lib/http-error";
import {
  findLeaks,
  findRedacted,
  redact,
  type Leak,
} from "@githost/lib/leaked";
import * as Queue from "@githost/lib/queue";
import * as QueueSql from "@githost/lib/queue-sql";
import type * as Account from "../account/account.ts";
import type * as Session from "../session/session.ts";
import * as Transcript from "./transcript.ts";
import * as TranscriptLeaks from "./transcript-leaks.ts";
import * as TranscriptOps from "./transcript-ops.ts";
import * as TranscriptRescanSql from "./transcript-rescan-sql.ts";
import * as TranscriptSql from "./transcript-sql.ts";

/**
 * One step's subrequests at most, fixed: the part's get and its redacted put, MAX_REVOKE_NOW other
 * accounts' ends, and the agent's narrowed grant delivered once.
 */
const RESCAN_COST = 2 + TranscriptLeaks.MAX_REVOKE_NOW + 1;

/** Most holder pairs a step records, and lets go of while a rescan started again clears the last's. */
const HOLDERS_PAGE = 64;

/** Most holders GET /transcripts/rescan answers: past them, `holders_more`. */
const MAX_HOLDERS = 1000;

const notFound = (): HttpError =>
  new HttpError({ status: 404, type: "not-found", message: "Not Found" });

/** Queue the next step: one waits at most, as the queue keeps one row per message. */
function scheduleStep(context: Account.Context): void {
  QueueSql.enqueue(
    context.sql,
    { type: "transcript/rescan" },
    { priority: Queue.PRIORITY_BACKGROUND },
  );
}

function stateOf(r: Transcript.Rescan): Session.TranscriptRescanState {
  return {
    startedAt: r.startedAt,
    doneAt: r.doneAt,
    session: r.session,
    at: r.at,
    redacted: r.redacted,
    ended: r.ended,
  };
}

/** `{again?}`; an empty body is `{}`. */
function parseRescanBody(v: unknown): Session.TranscriptRescanBody {
  if (typeof v !== "object" || v === null || Array.isArray(v))
    throw new HttpError({
      status: 422,
      type: "invalid",
      message: "The body is {again?}",
    });
  const again: unknown = Reflect.get(v, "again");
  if (again !== undefined && typeof again !== "boolean")
    throw new HttpError({
      status: 422,
      type: "invalid",
      message: "again is true or false",
    });
  return again === undefined ? {} : { again };
}

/**
 * POST /transcripts/rescan, at an agent's own object (404 for anyone else's): a rescan starts when
 * there's none yet, or the last is done and `again` asks for another. One that's running is queued
 * again, which re-arms a step the queue dropped (two never wait: the queue coalesces them). Where it
 * stands either way. No subrequest.
 */
function startRescan(
  context: Account.Context,
  body: Session.TranscriptRescanBody,
  now: number,
): Session.TranscriptRescanState {
  if (context.entity.type !== "Bot") throw notFound();
  const accountId = context.entity.accountId;
  return context.storage.transactionSync(() => {
    const was = TranscriptRescanSql.select(context.sql, accountId);
    if (was !== undefined && was.doneAt !== null && body.again !== true)
      return stateOf(was);
    const r =
      was === undefined || was.doneAt !== null
        ? TranscriptRescanSql.start(context.sql, accountId, now)
        : was;
    if (was === undefined || was.doneAt !== null)
      console.log(
        JSON.stringify({ event: "transcript-rescan-started", accountId }),
      );
    scheduleStep(context);
    return stateOf(r);
  });
}

/**
 * GET /transcripts/rescan, at an agent's own object (404 for anyone else's): where its rescan stands,
 * and the holders it found outside the agent's chain (MAX_HOLDERS at most, `holders_more` past them,
 * or when a step found more than it records); null for none.
 */
function rescanState(
  context: Account.Context,
): Session.TranscriptRescanRead | null {
  if (context.entity.type !== "Bot") throw notFound();
  const accountId = context.entity.accountId;
  const r = TranscriptRescanSql.select(context.sql, accountId);
  if (r === undefined) return null;
  // The last rescan's, not yet let go, aren't this one's.
  const { holders, more } =
    r.holdersClear !== 0
      ? { holders: [], more: false }
      : TranscriptRescanSql.selectHolders(context.sql, accountId, MAX_HOLDERS);
  return {
    ...stateOf(r),
    holders,
    holders_more: more || r.holdersPast > 0,
  };
}

/**
 * The (holder, kind) pairs in what a step scanned, outside the agent's chain: the credentials it
 * found, and those already redacted, past the tail (what lies wholly in it was the last step's). At
 * most HOLDERS_PAGE, by account and kind, and how many more.
 */
function holdersIn(
  context: Account.Context,
  joined: Uint8Array,
  tail: number,
  found: readonly Leak[],
): { readonly holders: Transcript.RescanHolder[]; readonly past: number } {
  const seen = new Map<string, Transcript.RescanHolder>();
  const shapes = [
    ...found.map((l) => ({ accountId: l.accountId, kind: l.token.charAt(2) })),
    ...findRedacted(joined).filter((r) => r.end > tail),
  ];
  if (shapes.length === 0) return { holders: [], past: 0 };
  const chain = TranscriptLeaks.chainOf(context);
  for (const s of shapes)
    if (!chain.has(s.accountId))
      seen.set(String(s.accountId) + s.kind, { id: s.accountId, kind: s.kind });
  const all = [...seen.values()].sort((a, b) =>
    a.id !== b.id ? a.id - b.id : a.kind < b.kind ? -1 : 1,
  );
  return {
    holders: all.slice(0, HOLDERS_PAGE),
    past: Math.max(0, all.length - HOLDERS_PAGE),
  };
}

/** Where the step scans: the part, its session, and the tail before the part's byte `from`. */
interface Place {
  readonly ref: Transcript.Ref;
  readonly part: Transcript.Part;
  readonly from: number;
  readonly tail: Uint8Array;
}

/**
 * The part at the cursor: the one holding its byte, else the first after it in its session (a gap:
 * no tail), else the next session's first part (from its keptFrom, no tail). Undefined when no
 * session is left.
 */
function placeOf(
  context: Account.Context,
  r: Transcript.Rescan,
): Place | undefined {
  const { sql } = context;
  const ref = { accountId: r.accountId, session: r.session };
  const here =
    r.session === "" ? undefined : TranscriptSql.selectPartFrom(sql, ref, r.at);
  if (here !== undefined)
    return here.start <= r.at
      ? { ref, part: here, from: r.at - here.start, tail: r.tail }
      : { ref, part: here, from: 0, tail: new Uint8Array(0) };
  const next = TranscriptSql.selectFirstPartAfter(sql, r.accountId, r.session);
  if (next === undefined) return undefined;
  return {
    ref: { accountId: r.accountId, session: next.session },
    part: { start: next.start, length: next.length, objectKey: next.objectKey },
    from: 0,
    tail: new Uint8Array(0),
  };
}

/**
 * The transcript/rescan message: one part scanned, its credentials answered and redacted, the cursor
 * moved past it and the next step queued; or, with no session left, the rescan done. A rescan that
 * isn't running does nothing. Run twice, it reaches the same end: ends are idempotent, and a part
 * already redacted holds nothing to find.
 */
async function stepRescan(
  context: Account.Context,
  rid: string,
  now: number,
): Promise<void> {
  const { sql } = context;
  const accountId = context.entity.accountId;
  const r = TranscriptRescanSql.select(sql, accountId);
  if (r === undefined || r.doneAt !== null) return;
  if (r.holdersClear !== 0) {
    // The last rescan's holders go first, a page a step, so this one's are its own.
    context.storage.transactionSync(() => {
      TranscriptRescanSql.clearHolders(sql, accountId, HOLDERS_PAGE);
      scheduleStep(context);
    });
    return;
  }
  const place = placeOf(context, r);
  if (place === undefined) {
    context.storage.transactionSync(() => {
      TranscriptRescanSql.finish(sql, accountId, now);
    });
    console.log(
      JSON.stringify({
        event: "transcript-rescan-done",
        accountId,
        redacted: r.redacted,
        ended: r.ended,
      }),
    );
    return;
  }
  const { ref, part, tail } = place;
  const end = part.start + part.length;
  const object = await context.env.transcripts.get(part.objectKey);
  if (object === null) {
    // Let go since it was read (dropped past MAX_BYTES, or its transcript's days passed).
    context.storage.transactionSync(() => {
      TranscriptRescanSql.advance(sql, accountId, {
        session: ref.session,
        at: end,
        tail: new Uint8Array(0),
        redacted: 0,
        ended: 0,
      });
      scheduleStep(context);
    });
    return;
  }
  const bytes = new Uint8Array(await object.arrayBuffer());
  const from = Math.min(place.from, bytes.length);
  const joined = new Uint8Array(tail.length + bytes.length - from);
  joined.set(tail);
  joined.set(bytes.subarray(from), tail.length);
  // What lies wholly in the tail was the last step's to find.
  const found = findLeaks(joined, Number.POSITIVE_INFINITY).leaks.filter(
    (l) => l.end > tail.length,
  );
  const held = holdersIn(context, joined, tail.length, found);
  if (held.past > 0)
    console.log(
      JSON.stringify({
        event: "transcript-rescan-holders-past",
        accountId,
        session: ref.session,
        offset: part.start,
        past: held.past,
      }),
    );
  if (found.length === 0) {
    context.storage.transactionSync(() => {
      TranscriptRescanSql.insertHolders(sql, accountId, held.holders);
      TranscriptRescanSql.advance(sql, accountId, {
        session: ref.session,
        at: end,
        tail: TranscriptLeaks.tailOf(joined),
        redacted: 0,
        ended: 0,
        holdersPast: held.past,
      });
      scheduleStep(context);
    });
    return;
  }
  console.log(
    JSON.stringify({
      event: "transcript-rescan-found",
      accountId,
      session: ref.session,
      offset: part.start,
    }),
  );
  // Ended before the redaction is stored: a step that dies between finds them again.
  const answered = await TranscriptLeaks.answerLeaks(
    context,
    rid,
    {
      session: ref.session,
      offset: part.start + from - tail.length,
      stored: tail.length,
    },
    found,
    now,
  );
  const redacted = redact(joined, found);
  const out = bytes.slice();
  out.set(redacted.subarray(tail.length), from);
  const objectKey = Transcript.partKey(ref, part.start, crypto.randomUUID());
  // On the gone list until the row takes it, so a step that dies after the put leaves nothing.
  context.storage.transactionSync(() => {
    TranscriptSql.markGone(
      sql,
      accountId,
      objectKey,
      Date.now() + Transcript.GONE_GRACE_MS,
    );
    TranscriptOps.scheduleAfterChange(context);
  });
  await context.env.transcripts.put(objectKey, out, {
    httpMetadata: { contentType: "application/x-ndjson" },
  });
  context.storage.transactionSync(() => {
    const after = Date.now() + Transcript.GONE_GRACE_MS;
    if (TranscriptSql.swapPartKey(sql, ref, part, objectKey, after)) {
      // A whole assembled from the old bytes holds them: it goes, and is assembled again when asked.
      TranscriptSql.dropWhole(sql, ref, after);
      // The live scanner's tail, if it ends here, as stored now.
      const kept = TranscriptSql.selectTail(sql, ref, end);
      if (kept.length > 0) {
        const fixed = kept.slice();
        for (let i = 0; i < fixed.length; i++) {
          const o = end - fixed.length + i - part.start;
          const b = o >= 0 ? out[o] : undefined;
          if (b !== undefined) fixed[i] = b;
        }
        TranscriptSql.upsertTail(sql, ref, end, fixed);
      }
    }
    TranscriptOps.scheduleAfterChange(context);
    TranscriptRescanSql.insertHolders(sql, accountId, held.holders);
    TranscriptRescanSql.advance(sql, accountId, {
      session: ref.session,
      at: end,
      tail: TranscriptLeaks.tailOf(redacted),
      redacted: answered.redacted,
      ended: answered.ended,
      holdersPast: held.past,
    });
    scheduleStep(context);
  });
}

export {
  HOLDERS_PAGE,
  MAX_HOLDERS,
  RESCAN_COST,
  parseRescanBody,
  rescanState,
  startRescan,
  stepRescan,
};

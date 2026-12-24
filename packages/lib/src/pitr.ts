// Point-in-time recovery of one Durable Object, the routes each recoverable Domain serves to api's
// S(api, admin) (docs/selfhost/data.md, "On a bad day"). Cloudflare keeps
// 30 days of every SQLite-backed object's history. Recovery is two calls on the object:
// - `POST /pitr {at} | {bookmark}` → 200 {bookmark, undo}: the next session starts at that moment
//   (a time in ms, or a bookmark such as an earlier recovery's `undo`); nothing changes yet. A
//   moment asked for while the audit log's last entries are still being sent answers 503; one the
//   storage refuses (local development keeps no history; Cloudflare, nothing past 30
//   days) answers 422 with its reason;
// - `POST /pitr/restart`: the object ends this session, so the next request opens the recovered
//   one. The call itself always fails, as the session it ran in is gone.
// Both run before the Domain reads its own state, so an object whose state is what went wrong can
// still be recovered.
import { failureLine } from "./failure-line.ts";
import type { DurableObjectState, SqlStorage } from "@cloudflare/workers-types";
import { HttpError, errorText } from "./http-error.ts";

/** Where to recover to: a time (ms since the epoch) or a bookmark. */
type PitrTarget = { readonly at: number } | { readonly bookmark: string };

interface PitrAnswer {
  /** The bookmark recovered to. */
  readonly bookmark: string;
  /** The bookmark of the state just before recovery: recover to it to undo this one. */
  readonly undo: string;
}

/**
 * How far back the storage can name a moment, less a minute for the call to get there. A change made
 * before that can't be gone back past: nothing from before it can be recovered to.
 */
const NAMEABLE_MS = 30 * 86_400_000 - 60_000;

/**
 * How long a recovery waits for the audit log's copies to reach their Tenant, from when the oldest was
 * written. Going back takes those still here with it. Past this, sending them is part of what's wrong
 * with the object, and it can still be recovered.
 */
const COPIES_WAIT_MS = 5 * 60_000;

/** The longest bookmark taken (Cloudflare's are well under). */
const MAX_BOOKMARK = 1_000;

const contract = (message: string): never => {
  throw new HttpError({ status: 400, type: "contract", message });
};

function isRecord(v: unknown): v is Readonly<Record<string, unknown>> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

/** `{at}` (a whole number of ms) or `{bookmark}` (non-empty): 400 for anything else. */
function pitrTargetOf(v: unknown): PitrTarget {
  if (!isRecord(v)) return contract("body must be a JSON object");
  const bookmark = v["bookmark"];
  if (
    typeof bookmark === "string" &&
    bookmark !== "" &&
    bookmark.length <= MAX_BOOKMARK
  )
    return { bookmark };
  const at = v["at"];
  if (typeof at === "number" && Number.isSafeInteger(at) && at >= 0)
    return { at };
  return contract("give at (ms since the epoch) or bookmark");
}

/** A change that was made elsewhere too, which going back to before it would undo only here. */
interface PitrBarrier {
  /** When it was made, in ms. */
  readonly at: number;
  /** What the refusal says. */
  readonly why: string;
}

/**
 * When the oldest entry of the object's audit log still on its way to its Tenant was written
 * (audit-sql.ts waitingSince); undefined when none is.
 */
type WaitingSince = (sql: SqlStorage) => number | undefined;

/** Whether an entry is on its way, and not stuck. No, where the storage can't say. */
function isSending(ctx: DurableObjectState, waiting: WaitingSince): boolean {
  try {
    const since = waiting(ctx.storage.sql);
    return since !== undefined && Date.now() - since < COPIES_WAIT_MS;
  } catch (error) {
    console.error(
      failureLine(
        "pitr: can't say what its audit log still has to send",
        error,
      ),
    );
    return false;
  }
}

/**
 * What `POST /pitr` asks: the next session starts at the moment named. One from before `barrier` is
 * refused (422 `pitr-refused`), with nothing changed. A barrier older than the storage can name refuses
 * no bookmark: asking for its own would fail, and refuse every recovery.
 *
 * A time is refused for now (503 `pitr-waiting`) while entries of the audit log are on their way. A
 * bookmark isn't: it's how a recovery is undone, which can't wait (api's admin-pitr.ts).
 */
async function setPitr(
  ctx: DurableObjectState,
  request: Request,
  waiting: WaitingSince,
  barrier?: PitrBarrier,
): Promise<PitrAnswer> {
  let body: unknown;
  try {
    body = await request.json();
  } catch {
    return contract("body must be a JSON object");
  }
  const to = pitrTargetOf(body);
  if ("at" in to && isSending(ctx, waiting))
    throw new HttpError({
      status: 503,
      type: "pitr-waiting",
      message:
        "What was just done here is still on its way to its owner's audit log, and going back now would lose it. Try again in a few seconds",
      retryAfter: 5,
    });
  try {
    if (barrier !== undefined && "at" in to && to.at <= barrier.at)
      throw new Error(barrier.why);
    const bookmark =
      "bookmark" in to
        ? to.bookmark
        : await ctx.storage.getBookmarkForTime(to.at);
    // Bookmarks sort by the time they mark.
    if (
      barrier !== undefined &&
      barrier.at > Date.now() - NAMEABLE_MS &&
      bookmark <= (await ctx.storage.getBookmarkForTime(barrier.at))
    )
      throw new Error(barrier.why);
    const undo = await ctx.storage.onNextSessionRestoreBookmark(bookmark);
    return { bookmark, undo };
  } catch (error) {
    throw new HttpError({
      status: 422,
      type: "pitr-refused",
      message:
        "point-in-time recovery refused: " +
        (error instanceof Error ? error.message : String(error)),
    });
  }
}

/** `POST /pitr`, for an object with no barrier. */
async function postPitr(
  ctx: DurableObjectState,
  request: Request,
  waiting: WaitingSince,
): Promise<Response> {
  return Response.json(await setPitr(ctx, request, waiting));
}

/**
 * `POST /pitr/restart`: end this session, so the next request opens the recovered one. The runtime
 * logs an abort as an exception, whatever its reason, so the reason says to an operator reading the
 * logs that this one is the recovery's own step and worked.
 */
function postPitrRestart(ctx: DurableObjectState): never {
  ctx.abort(
    "expected: point-in-time recovery restarts the object so it opens at the moment asked for",
  );
  throw new Error("the object didn't end its session");
}

export type { PitrAnswer, PitrBarrier, PitrTarget };
export { pitrTargetOf, postPitr, postPitrRestart, setPitr };

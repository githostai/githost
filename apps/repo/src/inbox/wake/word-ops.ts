// Word that somebody answered a question the agent's Claude Code asked (githost#841). The question and its
// answer are auth's: the Inbox only ends the wait githost's plugin holds open, so an open question costs no
// second connection. It's a signal and never a message: it wakes nobody, writes nothing, and says nothing of
// what was asked. An answer the plugin doesn't come for is withdrawn by auth, so memory is enough.
//
// Only the wait of the window that asked hears it, and only one that says it carries questions: a script of
// the agent's that waits for its notifications isn't somebody who can use the answer.
import { failureLine } from "@githost/lib/failure-line";
import type * as Inbox from "../inbox.ts";
import type * as Ctx from "../inbox-context.ts";
import { openSockets } from "../../sockets.ts";
import * as WakeSql from "./wake-sql.ts";

/**
 * How long after its last wait closed a plugin may still open another: it takes again at once, and after a
 * failed call at most a minute later (the plugin's MAX_BACKOFF_TICKS).
 */
const BACK_WITHIN_MS = 75_000;

/**
 * Whose wait it is: the window's, by its live generation, or where a runner started the session, which names
 * none, the session's. Undefined for a credential with neither, which nothing can be told apart from.
 */
function waiterOf(
  session: string | null,
  live: number | undefined,
): string | undefined {
  if (live !== undefined) return "live:" + String(live);
  return session === null ? undefined : "session:" + session;
}

function attached(ws: WebSocket, key: "waiter" | "over"): unknown {
  const kept: unknown = ws.deserializeAttachment();
  return typeof kept === "object" && kept !== null
    ? Reflect.get(kept, key)
    : undefined;
}

/** Whether this channel's wait ended, with a delivery or word of an answer: its client is closing it. */
const over = (ws: WebSocket): boolean => attached(ws, "over") === true;

/** What ends a channel's wait has been sent: nothing else goes on it. */
function end(ws: WebSocket): void {
  const kept: unknown = ws.deserializeAttachment();
  ws.serializeAttachment({
    ...(typeof kept === "object" ? kept : {}),
    over: true,
  });
}

/** End a channel's wait with the word. Whether it could be sent. */
function tell(ws: WebSocket): boolean {
  const frame: Inbox.ChannelFrame = { kind: "answered" };
  try {
    ws.send(JSON.stringify(frame));
    end(ws);
    return true;
  } catch (error) {
    console.warn(
      failureLine("inbox channel: word of an answer wasn't sent", error),
    );
    return false;
  }
}

/** A channel closed: when the plugin last waited, for whoever answers in the gap before its next wait. */
function closed(context: Ctx.Kept, ws: WebSocket, at: number): void {
  const waiter = attached(ws, "waiter");
  if (typeof waiter === "string") context.waited = { waiter, at };
}

/**
 * A wait opens, or a take asks: whether there's word for it. Said once, and a word whose time has passed not
 * at all, since auth has withdrawn the answer.
 */
function hear(context: Ctx.Kept, waiter: string, now: number): boolean {
  context.waited = { waiter, at: now };
  const { word } = context;
  if (word === undefined || word.waiter !== waiter) return false;
  context.word = undefined;
  return now < word.until;
}

/**
 * Somebody answered: tell the plugin that asked, and whether it hears. `until` null only asks that. The word is kept for its next wait
 * even when it was sent, because a wait that's just ending can take a frame nobody reads. `nobody` only
 * where the Inbox knows it: the agent went on in another window, nothing has listened since its session was
 * told gone, or its plugin's last wait closed longer ago than it ever pauses. After an eviction it's `unknown` until a
 * wait opens: an idle object leaves memory within seconds, so counting from there would seldom end. In both, auth
 * withdraws an answer that isn't taken.
 */
function answered(
  context: Ctx.Context,
  body: Inbox.QuestionAnsweredBody,
  now: number,
): Inbox.QuestionAnsweredAnswer {
  const { live, sessionId, until } = body;
  const waiter = waiterOf(sessionId, live);
  if (
    waiter === undefined ||
    (live !== undefined && live < WakeSql.selectLiveWindow(context.sql))
  )
    return { hears: "nobody" };
  const { waited } = context;
  const known = waited?.waiter === waiter;
  let sent = false;
  for (const ws of openSockets(context.state))
    if (attached(ws, "waiter") === waiter && !over(ws))
      sent = until === null || tell(ws) || sent;
  if (!sent) {
    if (
      !WakeSql.mayListen(WakeSql.select(context.sql), live !== undefined) ||
      (known && now - waited.at > BACK_WITHIN_MS)
    )
      return { hears: "nobody" };
  }
  if (until !== null) context.word = { waiter, until };
  if (sent) return { hears: "now" };
  return { hears: known ? "next" : "unknown" };
}

export { BACK_WITHIN_MS, answered, closed, end, hear, over, tell, waiterOf };

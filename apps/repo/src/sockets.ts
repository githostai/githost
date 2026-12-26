// The sockets an object keeps while it hibernates (ctx.acceptWebSocket): closing the object's half of one,
// and which of those it lists are open.
import type { WebSocket as Kept } from "@cloudflare/workers-types";

/**
 * Answer the other side's close with the object's own, first thing in webSocketClose. The runtime's automatic
 * answer (web_socket_auto_reply_to_close, on from 2026-04-07) doesn't cover a socket that hibernates:
 * "State and error behavior" in developers.cloudflare.com/workers/runtime-apis/websockets says so, and
 * without this call the other side hears of the end ten seconds later, as 1006, in the local runtime.
 * A code that only says how a socket ended (1005, 1006, 1015) can't be sent.
 */
function answerClose(ws: Kept, code: number): void {
  try {
    if (code === 1005 || code === 1006 || code === 1015) ws.close();
    else ws.close(code);
  } catch {
    // Already closed.
  }
}

/** The sockets something can still be sent on. One that's closing is listed too, until both sides have closed. */
const openSockets = (state: {
  getWebSockets(): readonly Kept[];
}): readonly Kept[] =>
  state.getWebSockets().filter((ws) => ws.readyState === WebSocket.OPEN);

export { answerClose, openSockets };

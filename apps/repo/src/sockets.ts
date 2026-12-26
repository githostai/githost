// The sockets an object keeps while it hibernates (ctx.acceptWebSocket): closing the object's half of one,
// and which of those it lists are open.
import type { WebSocket as Kept } from "@cloudflare/workers-types";

/**
 * Answer the other side's close with the object's own, first thing in webSocketClose. The runtime leaves it
 * to the object (developers.cloudflare.com/workers/runtime-apis/websockets), and without it the other side's
 * socket stays half open: a Worker that waited on one is kept running after it has answered, until
 * Cloudflare cuts it off. 1005 and 1006 say a close had no code, and can't be sent.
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

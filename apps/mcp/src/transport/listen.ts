// `subscriptions/listen` (MCP 2026-07-28): how a client on that revision hears that githost's tools
// changed (githost#710). It has no session, so nothing about its requests can say its list is old.
//
// Tools change only with a deploy, and a deploy doesn't reach a stream already open: that request
// stays on the code that accepted it, which can't know. So a stream says the list changed as it opens
// and every TELL_MS after, changed or not. The `tools/list` the client answers with is a new request,
// and that reaches the new code. TELL_MS is then about the longest a client goes without hearing.
//
// githost never ends a stream itself. Claude Code opens another when one ends, but only so many
// times: left idle, 2.1.354 stopped after five (probed on #710). Those are kept for the cuts githost
// doesn't choose, such as Cloudflare's own updates.
//
// The Worker holds the stream, with a timer and nothing else: no subrequest, and no Durable Object
// kept awake.
//
// Unasked calls: none, however long a stream stays open: its timers only write to it.
//
// Access ends: it stays open. It says only that githost's tools may have changed, which is no secret, and whatever
// the client asks next is a request of its own.
import type { RpcId } from "./transport.ts";
import { isRecord } from "./transport.ts";

const LISTEN_METHOD = "subscriptions/listen";
const SUBSCRIPTION_META = "io.modelcontextprotocol/subscriptionId";

/** How often an open stream says the tools changed. */
const TELL_MS = 10 * 60_000;
/** How often a comment goes down an open stream, so nothing between takes it for dead. */
const KEEPALIVE_MS = 30_000;

/** Whether the client asked to hear of changed tools: the one notification githost has to send. */
function wantsTools(params: Readonly<Record<string, unknown>>): boolean {
  const { notifications } = params;
  return isRecord(notifications) && notifications.toolsListChanged === true;
}

/**
 * The stream answering request `id`: what githost agreed to send, then that the tools changed (when
 * `tools`), now and every TELL_MS, with comments between, until the client leaves.
 */
function listenStream(id: RpcId, tools: boolean): Response {
  const text = new TextEncoder();
  const about = { [SUBSCRIPTION_META]: id };
  const timers: {
    alive?: ReturnType<typeof setInterval>;
    tell?: ReturnType<typeof setInterval>;
  } = {};
  const stop = (): void => {
    clearInterval(timers.alive ?? null);
    clearInterval(timers.tell ?? null);
  };
  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      const send = (message: Readonly<Record<string, unknown>>): void => {
        controller.enqueue(
          text.encode(
            "event: message\ndata: " +
              JSON.stringify({ jsonrpc: "2.0", ...message }) +
              "\n\n",
          ),
        );
      };
      send({
        method: "notifications/subscriptions/acknowledged",
        params: {
          _meta: about,
          notifications: tools ? { toolsListChanged: true } : {},
        },
      });
      if (tools) {
        const tell = (): void => {
          send({
            method: "notifications/tools/list_changed",
            params: { _meta: about },
          });
        };
        tell();
        timers.tell = setInterval(tell, TELL_MS);
      }
      timers.alive = setInterval(() => {
        controller.enqueue(text.encode(":\n\n"));
      }, KEEPALIVE_MS);
    },
    // The client closed it, which is how it cancels.
    cancel: stop,
  });
  return new Response(body, {
    headers: {
      "content-type": "text/event-stream",
      "cache-control": "no-store",
    },
  });
}

export { KEEPALIVE_MS, LISTEN_METHOD, TELL_MS, listenStream, wantsTools };

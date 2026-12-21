// `subscriptions/listen` (MCP 2026-07-28): how a client on that revision hears that githost's tools
// changed (githost#710). It has no session, so nothing about its requests can say its list is old.
//
// Tools change only with a deploy, and a deploy doesn't reach a stream already open: that request
// stays on the code that accepted it. So githost ends each stream after LISTEN_MS, the client opens
// another, which the new code answers, and each says the list changed as it opens, since the
// request doesn't say which list the client holds. LISTEN_MS is then about the longest a client goes
// without hearing, and a change made while it had no stream is heard on the next. Claude Code does
// its part: it opens another some seconds after one ends, and reads the list again when told
// (probed on #710 with 2.1.354).
//
// The Worker holds the stream, with a timer and nothing else: no subrequest, and no Durable Object
// kept awake. What a listener pays is one request, and the lists it reads, each LISTEN_MS.
import type { RpcId } from "./transport.ts";
import { isRecord } from "./transport.ts";

const LISTEN_METHOD = "subscriptions/listen";
const SUBSCRIPTION_META = "io.modelcontextprotocol/subscriptionId";

/** How long one stream is held before githost ends it. */
const LISTEN_MS = 10 * 60_000;
/** How often a comment goes down an open stream, so nothing between takes it for dead. */
const KEEPALIVE_MS = 30_000;

/** Whether the client asked to hear of changed tools: the one notification githost has to send. */
function wantsTools(params: Readonly<Record<string, unknown>>): boolean {
  const { notifications } = params;
  return isRecord(notifications) && notifications.toolsListChanged === true;
}

/**
 * The stream answering request `id`: what githost agreed to send, that the tools changed (when
 * `tools`), then nothing but comments until it ends with `result`, the request's own answer.
 */
function listenStream(
  id: RpcId,
  tools: boolean,
  result: Readonly<Record<string, unknown>>,
): Response {
  const text = new TextEncoder();
  const about = { [SUBSCRIPTION_META]: id };
  const meta = isRecord(result._meta) ? result._meta : {};
  const timers: {
    alive?: ReturnType<typeof setInterval>;
    end?: ReturnType<typeof setTimeout>;
  } = {};
  const stop = (): void => {
    clearInterval(timers.alive ?? null);
    clearTimeout(timers.end ?? null);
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
      if (tools)
        send({
          method: "notifications/tools/list_changed",
          params: { _meta: about },
        });
      timers.alive = setInterval(() => {
        controller.enqueue(text.encode(":\n\n"));
      }, KEEPALIVE_MS);
      timers.end = setTimeout(() => {
        stop();
        send({ id, result: { ...result, _meta: { ...meta, ...about } } });
        controller.close();
      }, LISTEN_MS);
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

export { KEEPALIVE_MS, LISTEN_METHOD, LISTEN_MS, listenStream, wantsTools };

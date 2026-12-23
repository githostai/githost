// An app's live connection (Vite's updates, an app's own WebSocket), relayed so that it ends when the person
// may no longer open the machine. While anything passes, their grant is asked for again every
// minute; a connection nothing passes on shows nobody anything. After a quiet spell longer than that, what
// comes first waits for the answer, so nothing passes for somebody who may no longer look.
//
// Unasked calls: the grant again each minute while something passes, at most MAX_CHECKS times, which the route
// declares.
//
// Access ends: at the next minute's asking, before anything more passes.
import type {
  CloseEvent,
  MessageEvent,
  WebSocket as WorkersWebSocket,
} from "@cloudflare/workers-types";
import { CHECK_MS, MAX_CHECKS } from "./routes.ts";
import type { Standing } from "./serve.ts";

/** The close a browser is given when its person may no longer look. */
const CLOSE_REFUSED = 4403;

/** Relay `app`, the machine's end, to the browser. `headers` go on its 101. */
function relay(
  app: WorkersWebSocket,
  headers: Headers,
  standing: () => Promise<Standing>,
): Response {
  const pair = new WebSocketPair();
  const [client, server] = [pair[0], pair[1]];
  app.accept();
  server.accept();
  let open = true;
  let checkedAt = Date.now();
  let checks = 0;
  const end = (code: number, reason: string): void => {
    if (!open) return;
    open = false;
    // 1005 and 1006 say a close had no code, and can't be sent.
    const shown = code === 1005 || code === 1006 ? 1000 : code;
    for (const ws of [app, server])
      try {
        ws.close(shown, reason);
      } catch {
        // Already closed.
      }
  };
  /** Messages that came while the grant was being asked for, in order, with where each goes. */
  let held:
    | Array<{
        readonly to: WorkersWebSocket;
        readonly data: string | ArrayBuffer;
      }>
    | undefined;
  const send = (to: WorkersWebSocket, data: string | ArrayBuffer): void => {
    if (!open) return;
    try {
      to.send(data);
    } catch {
      end(1011, "closed");
    }
  };
  /** Asks again when it's time. True while the answer is awaited, when what comes waits for it. */
  const checkOnUse = (): boolean => {
    if (held !== undefined) return true;
    if (Date.now() - checkedAt < CHECK_MS) return false;
    if (checks >= MAX_CHECKS) {
      end(CLOSE_REFUSED, "open the page again");
      return false;
    }
    checks += 1;
    checkedAt = Date.now();
    held = [];
    void standing().then((found) => {
      const waiting = held ?? [];
      held = undefined;
      if (found === "may-not") end(CLOSE_REFUSED, "you can't open this");
      // Couldn't be asked: what waited goes on, as it would have without asking, and it's asked again later.
      else for (const m of waiting) send(m.to, m.data);
    });
    return true;
  };
  const carry = (from: WorkersWebSocket, to: WorkersWebSocket): void => {
    from.addEventListener("message", (event: MessageEvent) => {
      const data = event.data as string | ArrayBuffer;
      if (checkOnUse()) held?.push({ to, data });
      else send(to, data);
    });
    from.addEventListener("close", (e: CloseEvent) => end(e.code, e.reason));
    from.addEventListener("error", () => end(1011, "closed"));
  };
  carry(server, app);
  carry(app, server);
  return new Response(null, { status: 101, headers, webSocket: client });
}

export { relay };

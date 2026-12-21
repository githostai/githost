// An app's live connection (Vite's updates, an app's own WebSocket), relayed so that it ends when the person
// may no longer open the machine. While anything passes, their grant is asked for again every few
// minutes; a connection nothing passes on shows nobody anything.
import type {
  CloseEvent,
  MessageEvent,
  WebSocket as WorkersWebSocket,
} from "@cloudflare/workers-types";
import { MAX_CHECKS } from "./routes.ts";

/** How often a connection in use asks again. */
const CHECK_MS = 5 * 60_000;
/** The close a browser is given when its person may no longer look. */
const CLOSE_REFUSED = 4403;

/** What a check found: they still may, they may not, or it couldn't be asked and is asked again later. */
type Standing = "may" | "may-not" | "unknown";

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
  const checkOnUse = (): void => {
    if (Date.now() - checkedAt < CHECK_MS) return;
    if (checks >= MAX_CHECKS) {
      end(CLOSE_REFUSED, "open the page again");
      return;
    }
    checks += 1;
    checkedAt = Date.now();
    void standing().then((found) => {
      if (found === "may-not") end(CLOSE_REFUSED, "you can't open this");
    });
  };
  const carry = (from: WorkersWebSocket, to: WorkersWebSocket): void => {
    from.addEventListener("message", (event: MessageEvent) => {
      checkOnUse();
      if (!open) return;
      try {
        to.send(event.data as string | ArrayBuffer);
      } catch {
        end(1011, "closed");
      }
    });
    from.addEventListener("close", (e: CloseEvent) => end(e.code, e.reason));
    from.addEventListener("error", () => end(1011, "closed"));
  };
  carry(server, app);
  carry(app, server);
  return new Response(null, { status: 101, headers, webSocket: client });
}

export type { Standing };
export { CHECK_MS, relay };

// An answer that goes on (an event stream, a chat app's reply, a large download), ended when its person may no
// longer open the machine (program#474, 1232). The body goes through a native pipe, so no code runs for each
// chunk; beside it, a timer asks again every minute for as long as it's open, as a live connection does
// (socket.ts). An answer that ends sooner never asks.
//
// Unasked calls: the grant again each minute while the answer goes on, at most MAX_CHECKS times, which the route
// declares.
//
// Access ends: at the next minute's asking.
import { CHECK_MS, MAX_CHECKS } from "./routes.ts";
import type { Standing } from "./serve.ts";

/** The two ends of a pipe that passes bytes on unchanged: workerd's `IdentityTransformStream`, in a test any. */
interface Pipe {
  readonly readable: ReadableStream<Uint8Array>;
  readonly writable: WritableStream;
}

/** `body`, read through `pipe`, ended once `standing` says they may not, or after the most checks one may make. */
function watched(
  body: ReadableStream<Uint8Array>,
  pipe: Pipe,
  standing: () => Promise<Standing>,
  every: number = CHECK_MS,
): ReadableStream<Uint8Array> {
  const stop = new AbortController();
  let done = false;
  let checks = 0;
  let timer: ReturnType<typeof setTimeout> | null = null;
  const next = (): void => {
    timer = setTimeout(() => {
      if (done) return;
      if (checks >= MAX_CHECKS) {
        stop.abort();
        return;
      }
      checks += 1;
      void standing().then((found) => {
        if (found === "may-not") stop.abort();
        else if (!done) next();
      });
    }, every);
  };
  next();
  void body
    .pipeTo(pipe.writable, { signal: stop.signal })
    .catch(() => undefined)
    .finally(() => {
      done = true;
      if (timer !== null) clearTimeout(timer);
    });
  return pipe.readable;
}

export type { Pipe };
export { watched };

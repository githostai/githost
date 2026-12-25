// A call the engine never answered, because it died with the call in it: asked once more.
//
// The engine works for a repository in a Container, which can end at any moment: out of memory, its
// machine lost, a deploy. What it was asked for is a function of the request (a read by commit id, a
// merge whose clock and key are given), so the same call again is safe: a merge writes the same pack
// under the same key, and nothing names that pack until the repository's own object lists it. The
// person who opened a commit or pressed Merge then waits a few seconds, and never hears of it
// (githost#1059).
//
// Once, not more: a request that itself ends the engine would end it for everyone else in the
// repository each time. One call more for each call to the engine, and only after a cut.
import { HttpError } from "@githost/lib/http-error";
import { failureLine } from "@githost/lib/failure-line";
import { ENGINE_CUT_TYPE } from "@githost/engine/contract";

/** Before the second call: long enough that a dead engine is known to be, so the call starts another. */
const AGAIN_MS = 1_000;

/**
 * Whether a call was cut on the way: EngineDomain says the engine stopped with it, or the runtime
 * marks it retryable (a Durable Object reset) or names a lost connection. Any other failure is one
 * another try would only repeat.
 */
function wasCut(e: unknown): boolean {
  if (e instanceof HttpError) return e.type === ENGINE_CUT_TYPE;
  return (
    e instanceof Error &&
    (Reflect.get(e, "retryable") === true ||
      /connection|network|disconnected|reset|broken|cut short/i.test(e.message))
  );
}

/** `call`'s answer, asked for once more if the first was cut. `action` names it in the log. */
async function onceMore<T>(
  action: string,
  call: () => Promise<T>,
  waitMs: number = AGAIN_MS,
): Promise<T> {
  try {
    return await call();
  } catch (e) {
    if (!wasCut(e)) throw e;
    console.warn(failureLine(`engine: ${action} was cut; again`, e));
    await scheduler.wait(waitMs);
    return await call();
  }
}

export { onceMore, wasCut };

// A time limit on a call made from the Tenant's queue, which runs one message at a time: while a call
// waits, so does everything queued behind it.
import { HttpError } from "@githost/lib/http-error";

/** How long a queued call to another object may take. */
const TOLD_WITHIN_MS = 10_000;

/**
 * `call`'s answer, or HttpError 504 once `ms` have passed. The call itself isn't stopped and may still
 * arrive, so only for one that's safe to make again.
 */
async function within<T>(call: Promise<T>, ms = TOLD_WITHIN_MS): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | null = null;
  const late = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => {
      reject(
        new HttpError({
          status: 504,
          type: "unavailable",
          message: "no answer in " + String(ms) + " ms",
        }),
      );
    }, ms);
  });
  try {
    return await Promise.race([call, late]);
  } finally {
    clearTimeout(timer);
  }
}

export { within };

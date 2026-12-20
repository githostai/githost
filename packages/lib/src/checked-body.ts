// A body passed on only if it's the one its sender hashed. What crosses between a Container and a Worker
// can arrive at its full length with blocks out of place (githost/githost#423, cloudflare/containers#270),
// so a length proves nothing: the sender states a hash, and the Worker that receives the body hashes it
// here as it streams by. The last slice waits until both are known, so a body that differs, in its bytes
// or its length, fails before its reader has all it was told to expect.
// R2 keeps nothing of such a write: a put cut short leaves no object, and one already there as it was, and
// a part cut short can be sent again (run against R2 itself, 2026-12-19: 8 MiB bodies cut 48 bytes short).
//
// No calls. One slice (sliced.ts, 1 MiB) is held at a time. Needs the Workers runtime (crypto.DigestStream,
// FixedLengthStream).
import { BodyChanged } from "./body-changed.ts";
import { sliced } from "./sliced.ts";

/** How long a hash that follows its body may take once the body has ended, in milliseconds. */
const HASH_WAIT = 10_000;

/** A body as its sender states it. */
interface BodyStated {
  /** Its length in bytes. */
  readonly size: number;
  /**
   * Its sha256, lowercase hex. A promise for one that follows the body: the last slice waits for it, and
   * the body fails if it rejects, or hasn't settled `wait` after the body ends.
   */
  readonly sha256: string | Promise<string>;
  /** In milliseconds: HASH_WAIT unless given. */
  readonly wait?: number | undefined;
}

interface BodyChecked {
  /** The body, at its stated length (a FixedLengthStream's); it errors before its last slice if it differs. */
  readonly stream: ReadableStream<Uint8Array>;
  /**
   * Set once the body is known to differ. Read it when the call that took the stream fails: that call's own
   * error may be the runtime's or R2's, with nothing of why. Read it when the call succeeds too: an empty
   * body has no last slice to hold, so its reader may finish before its hash is compared.
   */
  readonly changed: () => BodyChanged | undefined;
}

const hex = (bytes: ArrayBuffer): string =>
  [...new Uint8Array(bytes)]
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");

/** `hash`, or a failure once `wait` has passed without it. */
async function within(hash: Promise<string>, wait: number): Promise<string> {
  let timer: ReturnType<typeof setTimeout> | null = null;
  try {
    return await Promise.race([
      hash,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => {
          reject(new Error("the body ended and its hash never came"));
        }, wait);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

/** `body`, passed on whole only if it's what `stated` says. */
function checkedBody(
  body: ReadableStream<Uint8Array>,
  stated: BodyStated,
): BodyChecked {
  const digest = new crypto.DigestStream("SHA-256");
  // Left unread when the body fails first: each then rejects with no one waiting.
  digest.digest.catch(() => undefined);
  const sent = Promise.resolve(stated.sha256);
  sent.catch(() => undefined);
  const writer = digest.getWriter();
  const fixed = new FixedLengthStream(stated.size);
  let held: Uint8Array | undefined;
  let length = 0;
  let changed: BodyChanged | undefined;
  void sliced(body)
    .pipeThrough(
      new TransformStream<Uint8Array, Uint8Array>({
        async transform(slice, out) {
          length += slice.byteLength;
          // Before the held slice goes: with it the reader might have all it was told to expect.
          if (length > stated.size) {
            changed = new BodyChanged(stated.size, {
              length: `at least ${String(length)}`,
            });
            throw changed;
          }
          await writer.write(slice);
          if (held !== undefined) out.enqueue(held);
          held = slice;
        },
        async flush(out) {
          if (length < stated.size) {
            changed = new BodyChanged(stated.size, { length: String(length) });
            throw changed;
          }
          await writer.close();
          const arrived = hex(await digest.digest);
          const expected = await within(sent, stated.wait ?? HASH_WAIT);
          if (arrived !== expected) {
            changed = new BodyChanged(stated.size, {
              arrived,
              sent: expected,
            });
            throw changed;
          }
          if (held !== undefined) out.enqueue(held);
        },
      }),
    )
    .pipeTo(fixed.writable)
    .catch(async (e: unknown) => {
      // Whoever reads the stream hears of it there.
      await writer.abort(e).catch(() => undefined);
    });
  return { stream: fixed.readable, changed: () => changed };
}

export type { BodyChecked as Checked, BodyStated as Stated };
export { BodyChanged, checkedBody };

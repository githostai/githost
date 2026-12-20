// The body the engine stores, followed by its SHA-256 (crates/engine/src/checked.rs) as the last TAIL
// bytes. After it and not in a header, because the engine sends a push on while it's still arriving,
// and knows its hash only at the end. Its MD5, which R2's ETags are made of, is taken here as it
// streams by, where it's native, so the engine hashes each body once. The engine says so with
// `x-githost-tail: sha256`. Without it, a POST's body is followed by its SHA-256 and then its MD5
// (OLD_TAIL), as an engine in a Container started before this sends it; that MD5 isn't read.
//
// Untested: a Worker killed partway through a put. What R2 does with a put whose stream fails or
// stops short was tried on R2 itself, and it keeps nothing.
import type { BodyChanged } from "@githost/lib/body-changed";
import { checkedBody } from "@githost/lib/checked-body";
import { sliced } from "./packstore.ts";

/** The bytes after a body: its SHA-256. */
export const TAIL = 32;
/** The bytes after a body without `x-githost-tail`: its SHA-256 and its MD5. */
export const OLD_TAIL = 48;

const hex = (bytes: Uint8Array): string =>
  [...bytes].map((b) => b.toString(16).padStart(2, "0")).join("");

/** `body`'s first `size` bytes as a stream, and the `after` bytes after them once they've come. */
function parted(
  body: ReadableStream<Uint8Array>,
  size: number,
  after: number,
): { first: ReadableStream<Uint8Array>; tail: Promise<Uint8Array> } {
  const rest = new Uint8Array(after);
  const { promise, resolve, reject } = Promise.withResolvers<Uint8Array>();
  // Left unread when the body fails before its end.
  promise.catch(() => undefined);
  let passed = 0;
  let had = 0;
  const wrong = (): Error => {
    const e = new Error(
      `a body of ${String(size)} bytes and its hash came as another length`,
    );
    reject(e);
    return e;
  };
  const first = sliced(body).pipeThrough(
    new TransformStream<Uint8Array, Uint8Array>({
      transform(piece, out) {
        const now = piece.subarray(0, size - passed);
        const beyond = piece.subarray(now.length);
        if (had + beyond.length > after) throw wrong();
        rest.set(beyond, had);
        had += beyond.length;
        passed += now.length;
        if (now.length > 0) out.enqueue(now);
      },
      flush() {
        if (passed !== size || had !== after) throw wrong();
        resolve(rest);
      },
    }),
  );
  return { first, tail: promise };
}

export interface HashedBody {
  /** The body alone, at its length: it fails before its end unless it's what its SHA-256 says. */
  readonly stream: ReadableStream<Uint8Array>;
  /** Its MD5 in hex, as it arrived: the ETag R2 gives it as a whole object. Known once `stream` has ended. */
  readonly md5: Promise<string>;
  /** Set when the stream failed because what arrived isn't what was sent. */
  readonly changed: () => BodyChanged | undefined;
}

/** `body`: `size` bytes, then `after` bytes (TAIL or OLD_TAIL) that start with their SHA-256. */
export function hashedBody(
  body: ReadableStream<Uint8Array>,
  size: number,
  after: number,
): HashedBody {
  const { first, tail } = parted(body, size, after);
  const sha256 = tail.then((t) => hex(t.subarray(0, TAIL)));
  sha256.catch(() => undefined);
  // Before the check, which ends in the stream of fixed length a put needs.
  const digest = new crypto.DigestStream("MD5");
  const md5 = digest.digest.then((d) => hex(new Uint8Array(d)));
  // Left unread when the body fails first.
  md5.catch(() => undefined);
  const writer = digest.getWriter();
  const summed = first.pipeThrough(
    new TransformStream<Uint8Array, Uint8Array>({
      async transform(piece, out) {
        await writer.write(piece);
        out.enqueue(piece);
      },
      async flush() {
        await writer.close();
      },
    }),
  );
  const { stream, changed } = checkedBody(summed, { size, sha256 });
  return { stream, md5, changed };
}

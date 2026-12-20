// The body the engine stores, followed by its hashes (crates/engine/src/checked.rs): its SHA-256, then
// its MD5, as the last TAIL bytes. After it and not in a header, because the engine sends a push on
// while it's still arriving, and knows its hash only at the end.
//
// Untested: a Worker killed partway through a put. What R2 does with a put whose stream fails or
// stops short was tried on R2 itself, and it keeps nothing.
import type { BodyChanged } from "@githost/lib/body-changed";
import { checkedBody } from "@githost/lib/checked-body";
import { sliced } from "./packstore.ts";

const SHA256 = 32;
const MD5 = 16;
/** The bytes after a body: its hashes. */
export const TAIL = SHA256 + MD5;

const hex = (bytes: Uint8Array): string =>
  [...bytes].map((b) => b.toString(16).padStart(2, "0")).join("");

/** `body`'s first `size` bytes as a stream, and the TAIL after them once they've come. */
function parted(
  body: ReadableStream<Uint8Array>,
  size: number,
): { first: ReadableStream<Uint8Array>; tail: Promise<Uint8Array> } {
  const rest = new Uint8Array(TAIL);
  const { promise, resolve, reject } = Promise.withResolvers<Uint8Array>();
  // Left unread when the body fails before its end.
  promise.catch(() => undefined);
  let passed = 0;
  let had = 0;
  const wrong = (): Error => {
    const e = new Error(
      `a body of ${String(size)} bytes and its hashes came as another length`,
    );
    reject(e);
    return e;
  };
  const first = sliced(body).pipeThrough(
    new TransformStream<Uint8Array, Uint8Array>({
      transform(piece, out) {
        const now = piece.subarray(0, size - passed);
        const after = piece.subarray(now.length);
        if (had + after.length > TAIL) throw wrong();
        rest.set(after, had);
        had += after.length;
        passed += now.length;
        if (now.length > 0) out.enqueue(now);
      },
      flush() {
        if (passed !== size || had !== TAIL) throw wrong();
        resolve(rest);
      },
    }),
  );
  return { first, tail: promise };
}

export interface HashedBody {
  /** The body alone, at its length: it fails before its end unless it's what its SHA-256 says. */
  readonly stream: ReadableStream<Uint8Array>;
  /** Its stated MD5 in hex: the ETag R2 gives it as a whole object. Known once `stream` has ended. */
  readonly md5: Promise<string>;
  /** Set when the stream failed because what arrived isn't what was sent. */
  readonly changed: () => BodyChanged | undefined;
}

/** `body`: `size` bytes, then their hashes. */
export function hashedBody(
  body: ReadableStream<Uint8Array>,
  size: number,
): HashedBody {
  const { first, tail } = parted(body, size);
  const sha256 = tail.then((t) => hex(t.subarray(0, SHA256)));
  const md5 = tail.then((t) => hex(t.subarray(SHA256)));
  sha256.catch(() => undefined);
  md5.catch(() => undefined);
  const { stream, changed } = checkedBody(first, { size, sha256 });
  return { stream, md5, changed };
}

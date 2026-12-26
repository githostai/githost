import { sliced } from "@githost/lib/sliced";

/** Small, since every upload under way holds a slice or two of the memory they share. */
const SLICE = 256 * 1024;

/** A body on its way to R2, held to its length. */
interface ExactBody {
  /** What R2 takes: a stream that says its length, and fails if the body has another. */
  readonly readable: ReadableStream<Uint8Array>;
  /**
   * False when the body was at fault: it ended short, ran over, or was cut off. True when it wasn't,
   * so a put that failed all the same is R2's failure. Settles once the body or R2 is done; never rejects.
   */
  readonly whole: Promise<boolean>;
}

/**
 * `body` as a stream of exactly `bytes` bytes, counted as they pass. R2's put fails alike for a short
 * body and for a fault of its own, so only a count, and which side failed, can say whose it was.
 *
 * Read in slices, since each chunk JavaScript passes into a native stream can keep some memory until
 * the stream ends (docs/contributing/git.md, "Pass a body on natively"). Counted in the 4 KiB pieces
 * a body comes in, uploads kept 34 to 46 MiB for each GiB under way, of the 128 MB that all the
 * requests in an isolate share (apps/git's upload-memory.test.ts). A body made in JavaScript passes
 * in its own pieces.
 */
function exactBody(body: ReadableStream<Uint8Array>, bytes: number): ExactBody {
  const { readable, writable } = new FixedLengthStream(bytes);
  return { readable, whole: pass(body, writable, bytes) };
}

async function pass(
  body: ReadableStream<Uint8Array>,
  writable: WritableStream,
  bytes: number,
): Promise<boolean> {
  const reader = sliced(body, SLICE).getReader();
  const writer = writable.getWriter();
  // Each failure is met where it happens, below.
  writer.closed.catch(() => undefined);
  const refuse = async (why: unknown): Promise<false> => {
    await writer.abort(why).catch(() => undefined);
    return false;
  };
  let received = 0;
  for (;;) {
    let slice: Uint8Array | undefined;
    try {
      slice = (await reader.read()).value;
    } catch (error) {
      return await refuse(error);
    }
    if (slice === undefined) break;
    received += slice.byteLength;
    if (received > bytes) {
      const long = new Error("the body is longer than it said");
      await reader.cancel(long).catch(() => undefined);
      return await refuse(long);
    }
    try {
      await writer.write(slice);
    } catch (error) {
      // R2 stopped taking it.
      await reader.cancel(error).catch(() => undefined);
      return true;
    }
  }
  if (received < bytes) return await refuse(new Error("the body ended short"));
  // R2 has every byte: what it makes of them is the put's to say.
  await writer.close().catch(() => undefined);
  return true;
}

export type { ExactBody };
export { exactBody };

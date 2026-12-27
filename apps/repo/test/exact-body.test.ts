// exactBody: whose fault it is when a body doesn't reach R2 whole (../src/exact-body.ts).
import { describe, expect, it } from "vitest";
import { exactBody } from "../src/exact-body.ts";

const MIB = 2 ** 20;

/** A body of `bytes` bytes in pieces, failing after them when `then` says so. */
function bodyOf(bytes: number, then?: Error): ReadableStream<Uint8Array> {
  let left = bytes;
  return new ReadableStream({
    pull(c) {
      if (left > 0) {
        const n = Math.min(left, 65_536);
        left -= n;
        c.enqueue(new Uint8Array(n));
      } else if (then === undefined) c.close();
      else c.error(then);
    },
  });
}

describe("a body held to its length", () => {
  it("passes one that's as long as it says", async () => {
    const { readable, whole } = exactBody(bodyOf(3 * MIB), 3 * MIB);
    expect((await new Response(readable).arrayBuffer()).byteLength).toBe(
      3 * MIB,
    );
    expect(await whole).toBe(true);
  });

  it("fails one that's short, too long, or cut off, and says the body was at fault", async () => {
    for (const [body, bytes] of [
      [bodyOf(MIB), 2 * MIB],
      [bodyOf(2 * MIB), MIB],
      [bodyOf(MIB, new Error("the client left")), 2 * MIB],
    ] as const) {
      const { readable, whole } = exactBody(body, bytes);
      await expect(new Response(readable).arrayBuffer()).rejects.toThrow();
      expect(await whole).toBe(false);
    }
  });

  it("doesn't blame the body when storage stops taking it", async () => {
    let canceled = false;
    const body = new ReadableStream<Uint8Array>({
      pull(c) {
        c.enqueue(new Uint8Array(65_536));
      },
      cancel() {
        canceled = true;
      },
    });
    const { readable, whole } = exactBody(body, 50 * MIB);
    const reader = readable.getReader();
    await reader.read();
    await reader.cancel(new Error("storage failed"));
    expect(await whole).toBe(true);
    // And nobody goes on sending it.
    expect(canceled).toBe(true);
  });
});

// checkedBody (src/checked-body.ts) in workerd, whose DigestStream, FixedLengthStream and BYOB readers it
// stands on: a body passes whole only when it's what its sender stated, and what fails has never given
// its reader the last of it.
import { describe, expect, it } from "vitest";
import { checkedBody, type Stated } from "../../src/checked-body.ts";

const MIB = 1 << 20;
const BLOCK = 4096;

/** Bytes that differ along their length, no two blocks alike. */
function bytesOf(n: number): Uint8Array {
  const b = new Uint8Array(n);
  for (let i = 0; i < n; i++) b[i] = (i * 31 + (i >> 8) * 7 + (i >> 16)) & 0xff;
  return b;
}

async function sha256(b: Uint8Array): Promise<string> {
  const d = new Uint8Array(await crypto.subtle.digest("SHA-256", b));
  return [...d].map((x) => x.toString(16).padStart(2, "0")).join("");
}

interface Source {
  body: ReadableStream<Uint8Array>;
  cancelled: () => boolean;
}

/** `b` as a body in pieces of 64 KiB, as a byte stream unless `plain`; it fails after `failAt` bytes if given. */
function source(
  b: Uint8Array,
  { plain = false, failAt }: { plain?: boolean; failAt?: number } = {},
): Source {
  let at = 0;
  let cancelled = false;
  const pull = (c: {
    enqueue(chunk: Uint8Array): void;
    close(): void;
    error(e: unknown): void;
  }): void => {
    if (failAt !== undefined && at >= failAt) {
      c.error(new Error("the sender went away"));
      return;
    }
    if (at >= b.length) {
      c.close();
      return;
    }
    // A copy: a byte stream takes the buffer it's given.
    c.enqueue(b.slice(at, at + 65_536));
    at += 65_536;
  };
  const cancel = (): void => {
    cancelled = true;
  };
  return {
    body: plain
      ? new ReadableStream<Uint8Array>({ pull, cancel })
      : new ReadableStream({ type: "bytes", pull, cancel }),
    cancelled: () => cancelled,
  };
}

/** What a reader gets of `body` stated so: its bytes, and the error it ended in, if it did. */
async function readOf(
  body: ReadableStream<Uint8Array>,
  stated: Stated,
): Promise<{ got: Uint8Array; error: unknown; changed: string | undefined }> {
  const checked = checkedBody(body, stated);
  const got: Uint8Array[] = [];
  let error: unknown;
  const reader = checked.stream.getReader();
  try {
    for (;;) {
      const r = await reader.read();
      if (r.done) break;
      got.push(r.value);
    }
  } catch (e) {
    error = e;
  }
  return {
    got: new Uint8Array(await new Blob(got).arrayBuffer()),
    error,
    changed: checked.changed()?.message,
  };
}

const same = (a: Uint8Array, b: Uint8Array): boolean =>
  a.length === b.length && a.every((x, i) => x === b[i]);

describe("checkedBody", () => {
  for (const plain of [false, true])
    for (const size of [0, 1, 70_001, MIB, 3 * MIB + 17])
      it(`passes the body its sender hashed: ${String(size)} bytes${plain ? ", from a stream with no BYOB reader" : ""}`, async () => {
        const b = bytesOf(size);
        const r = await readOf(source(b, { plain }).body, {
          size,
          sha256: await sha256(b),
        });
        expect(r.error).toBeUndefined();
        expect(r.changed).toBeUndefined();
        expect(same(r.got, b)).toBe(true);
      });

  for (const plain of [false, true])
    it(`fails a body with a byte flipped or two blocks swapped before its end${plain ? ", from a stream with no BYOB reader" : ""}`, async () => {
      const b = bytesOf(3 * MIB + 17);
      const sent = await sha256(b);
      const flipped = b.slice();
      flipped[5] = (flipped[5] ?? 0) ^ 1;
      const swapped = b.slice();
      swapped.set(b.subarray(BLOCK, 2 * BLOCK), 0);
      swapped.set(b.subarray(0, BLOCK), BLOCK);
      for (const wrong of [flipped, swapped]) {
        const r = await readOf(source(wrong, { plain }).body, {
          size: b.length,
          sha256: sent,
        });
        expect(r.error).toBeDefined();
        expect(r.changed).toBe(
          `the body arrived changed: ${String(b.length)} bytes hash to ${await sha256(wrong)}, sent as ${sent}`,
        );
        expect(r.got.length).toBeLessThan(b.length);
      }
    });

  it("gives nothing at all of a changed body of one slice or less", async () => {
    const b = bytesOf(MIB);
    const r = await readOf(source(b).body, {
      size: MIB,
      sha256: await sha256(bytesOf(5)),
    });
    expect(r.error).toBeDefined();
    expect(r.got.length).toBe(0);
  });

  it("says an empty body isn't the one stated, though its reader may have finished", async () => {
    const r = await readOf(source(bytesOf(0)).body, {
      size: 0,
      sha256: await sha256(bytesOf(1)),
    });
    await scheduler.wait(10);
    expect(r.got.length).toBe(0);
    const checked = checkedBody(source(bytesOf(0)).body, {
      size: 0,
      sha256: await sha256(bytesOf(1)),
    });
    await new Response(checked.stream).arrayBuffer().catch(() => undefined);
    await scheduler.wait(10);
    expect(checked.changed()).toBeDefined();
  });

  it("fails a body longer than stated before its reader has the length stated, and a shorter one", async () => {
    const b = bytesOf(3 * MIB);
    for (const size of [MIB, 2 * MIB, MIB + 5, 3 * MIB - 1]) {
      // Stated as the sha256 of the part that would fit: a prefix is refused even then.
      const s = source(b);
      const r = await readOf(s.body, {
        size,
        sha256: await sha256(b.slice(0, size)),
      });
      expect(r.error).toBeDefined();
      expect(r.changed).toMatch(/^the body arrived changed: at least \d+ of/);
      expect(r.got.length).toBeLessThan(size);
    }
    const r = await readOf(source(b).body, {
      size: 3 * MIB + 1,
      sha256: await sha256(b),
    });
    expect(r.error).toBeDefined();
    expect(r.changed).toBe(
      `the body arrived changed: ${String(3 * MIB)} of the ${String(3 * MIB + 1)} bytes stated`,
    );
    expect(r.got.length).toBeLessThan(b.length);
  });

  it("waits for a hash that follows the body, and fails when it's refused or never comes", async () => {
    const b = bytesOf(2 * MIB + 9);
    const sum = await sha256(b);
    const late = await readOf(source(b).body, {
      size: b.length,
      sha256: scheduler.wait(50).then(() => sum),
    });
    expect(late.error).toBeUndefined();
    expect(same(late.got, b)).toBe(true);
    for (const hash of [
      scheduler.wait(50).then(() => Promise.reject<string>(new Error("gone"))),
      new Promise<string>(() => undefined),
    ]) {
      const r = await readOf(source(b).body, {
        size: b.length,
        sha256: hash,
        wait: 100,
      });
      expect(r.error).toBeDefined();
      expect(r.changed).toBeUndefined();
      expect(r.got.length).toBeLessThan(b.length);
    }
  });

  it("fails with a body that fails, its hash never asked for", async () => {
    const b = bytesOf(3 * MIB);
    const r = await readOf(source(b, { failAt: 2 * MIB + 65_536 }).body, {
      size: b.length,
      sha256: Promise.reject<string>(new Error("gone")),
    });
    expect(r.error).toBeDefined();
    expect(r.changed).toBeUndefined();
    expect(r.got.length).toBeLessThan(b.length);
  });

  it("cancels its source when its reader stops", async () => {
    const b = bytesOf(8 * MIB);
    const s = source(b);
    const checked = checkedBody(s.body, {
      size: b.length,
      sha256: await sha256(b),
    });
    const reader = checked.stream.getReader();
    await reader.read();
    await reader.cancel(new Error("enough"));
    await scheduler.wait(20);
    expect(s.cancelled()).toBe(true);
    expect(checked.changed()).toBeUndefined();
  });
});

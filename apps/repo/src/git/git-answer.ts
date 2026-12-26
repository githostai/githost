import type { ReadableStream, WritableStream } from "@cloudflare/workers-types";

/** Where an answer's pieces go: one native stream, read by git's Worker. */
export type Into = WritableStream<Uint8Array>;

/**
 * A piece of an answer that writes itself, for one that waits, chooses or says progress as it goes.
 * It leaves the stream open for what follows, and a failure it throws aborts the answer.
 */
export type Piped = (into: Into) => Promise<void>;

/**
 * A piece of an answer: bytes, a stream piped as it comes, or a piece that writes itself. A stream
 * here is a native body (R2's, another Worker's), which the runtime pipes without JavaScript. One made
 * in JavaScript (`new ReadableStream`, a TransformStream) costs memory that grows with what passes
 * until it ends, about 25 MiB a GiB, and every answer in the isolate shares its 128 MB (githost#1116).
 */
export type Part = Uint8Array | ReadableStream<Uint8Array> | Piped;

/** `bytes`, once they've been read. */
export async function put(into: Into, bytes: Uint8Array): Promise<void> {
  const writer = into.getWriter();
  try {
    await writer.write(bytes);
  } finally {
    writer.releaseLock();
  }
}

/** Each piece in order, leaving the stream open. */
export async function pipe(parts: readonly Part[], into: Into): Promise<void> {
  for (const part of parts) {
    if (part instanceof Uint8Array) await put(into, part);
    else if (typeof part === "function") await part(into);
    else await part.pipeTo(into, { preventClose: true });
  }
}

/**
 * An NDJSON answer and the bytes after it, in order: each stream is piped natively. A stream that
 * fails mid-way aborts the answer, which reaches git through its service binding as a read error,
 * not a clean end (apps/git/test/node/repo-abort.test.ts holds that in workerd).
 */
export function answer(parts: readonly Part[]): Response {
  return answerAfter([], async () => parts);
}

/**
 * An answer whose status leaves now: `first` at once, then what `rest` comes to, however long it
 * takes. git's Worker answers git when the first line comes, so a build that waits for room (up to
 * the engine gate's 120 s) holds no response headers back. `rest`
 * says its own failures as lines: one it throws aborts the answer, which git's Worker says on band 3.
 */
export function answerAfter(
  first: readonly Part[],
  rest: () => Promise<readonly Part[]>,
): Response {
  const { readable, writable } = new IdentityTransformStream();
  const piped = async (): Promise<void> => {
    await pipe(first, writable);
    await pipe(await rest(), writable);
    await writable.close();
  };
  piped().catch(async (error: unknown) => {
    await writable.abort(error).catch(() => undefined);
  });
  return new Response(readable, {
    headers: { "Content-Type": "application/x-ndjson" },
  });
}

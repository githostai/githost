// A stream of known length, so a call that sends it carries its Content-Length. Taken by name: web
// compiles with the DOM's stream types, where workerd's FixedLengthStream has no name.

/** `body`, which is `bytes` bytes, as a stream that says so; one of another length errors. */
export function fixedLength(
  body: ReadableStream<Uint8Array>,
  bytes: number,
): ReadableStream<Uint8Array> {
  const Fixed = Reflect.get(globalThis, "FixedLengthStream") as new (
    n: number,
  ) => {
    readable: ReadableStream<Uint8Array>;
    writable: Parameters<ReadableStream<Uint8Array>["pipeTo"]>[0];
  };
  const { readable, writable } = new Fixed(bytes);
  void body.pipeTo(writable).catch(() => undefined);
  return readable;
}

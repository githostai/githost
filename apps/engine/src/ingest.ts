// The push bytes a Container has taken in since it started (engine-size.ts `restartAfter`), kept so
// that no push's body touches the Engine DO's storage while it streams.
//
// Why: when a Durable Object shuts down (a deploy's code update reaching its max_delay, which the
// Engine object, never idle, always does), Cloudflare lets in-flight requests finish only if they
// don't access its storage; one that does "will be stopped immediately"
// (durable-objects/concepts/durable-object-lifecycle, "Shutdown behavior"). The count used to be
// read and written at every MiB of a push, so every push over 1 MiB in flight at a deploy was cut
// ("unpacker error"). Now a stream only adds to memory, and the count is read and written at a
// call's start, before any body streams, and only as it crosses each sixteenth of the restart:
// losing what a reset cuts short costs only a later restart.
//
// Kept apart from engine-domain.ts, which needs the Workers runtime, so node's tests can reach it.

/** Where the count persists: the Engine DO's KV ("ingested"). */
export interface IngestStore {
  get(): number | undefined;
  put(total: number): void;
}

export class Ingest {
  /** The count as last read or settled; undefined until a call's start reads it. */
  #stored: number | undefined;
  /** The count the store holds: what was read, or last written. */
  #written = 0;
  /** Bytes streams have added since. */
  #pending = 0;

  readonly #store: IngestStore;

  constructor(store: IngestStore) {
    this.#store = store;
  }

  /** During a stream: memory only, never the store. */
  add(n: number): void {
    this.#pending += n;
  }

  /**
   * At a call's start, before its body streams: read the count once, add what streams have added
   * since, → the total. It's written only when it crosses a multiple of `step` (the Engine DO's is
   * a sixteenth of restartAfter), not at every push: an eviction loses less than a step, which only
   * puts the restart later by that much.
   */
  settle(step = 1): number {
    if (this.#stored === undefined) {
      this.#stored = this.#store.get() ?? 0;
      this.#written = this.#stored;
    }
    const total = this.#stored + this.#pending;
    if (Math.floor(total / step) > Math.floor(this.#written / step)) {
      this.#store.put(total);
      this.#written = total;
    }
    this.#stored = total;
    this.#pending = 0;
    return total;
  }

  /** A new Container started (at a call's start): nothing taken in yet. */
  reset(): void {
    this.#store.put(0);
    this.#stored = 0;
    this.#written = 0;
    this.#pending = 0;
  }
}

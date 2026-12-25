// Readers who aren't signed in and ask for the same thing at the same moment wait for one read.
//
// A page many people open at once, just after a push, isn't kept yet (code-cache.ts, code-front.ts), and each of
// them would ask the engine for it. They're all the same reader here: each was let in as nobody in particular, so
// what one may see all may. Somebody signed in never waits for theirs, which takes its turn at the engine.
//
// Kept by the object's storage, not in the module: another object, or this one started again, has reads of its own,
// and one that ended with its object would never answer.

import type { DurableObjectStorage } from "@cloudflare/workers-types";

const underWay = new WeakMap<
  DurableObjectStorage,
  Map<string, Promise<unknown>>
>();

/** `read`'s answer, or that of the same one (`key`: everything its answer depends on) already under way. */
async function together<T>(
  storage: DurableObjectStorage,
  key: string,
  read: () => Promise<T>,
): Promise<T> {
  const reads = underWay.get(storage) ?? new Map<string, Promise<unknown>>();
  underWay.set(storage, reads);
  const other = reads.get(key);
  // The key says which read it is, and so its answer's type, as code-cache.ts reads what it kept.
  if (other !== undefined) return (await other) as T;
  const mine = read();
  reads.set(key, mine);
  try {
    return await mine;
  } finally {
    reads.delete(key);
  }
}

export { together };

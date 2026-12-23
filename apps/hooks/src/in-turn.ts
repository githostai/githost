// Running a push's mods within what Cloudflare lets one request have going.

/** Isolates one request may have answering at once: Cloudflare's limit for a Worker (Dynamic Workers, Limits). */
export const AT_ONCE = 4;

/** `run` on each of `items`, AT_ONCE at a time, the answers in their order. */
export async function inTurn<T, R>(
  items: readonly T[],
  run: (item: T) => Promise<R>,
): Promise<R[]> {
  const out: R[] = [];
  let next = 0;
  const lane = async (): Promise<void> => {
    for (let i = next++; i < items.length; i = next++) {
      const item = items[i];
      if (item !== undefined) out[i] = await run(item);
    }
  };
  await Promise.all(Array.from({ length: AT_ONCE }, lane));
  return out;
}

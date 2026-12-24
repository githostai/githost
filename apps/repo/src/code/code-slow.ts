// The line a slow code read leaves in the log (githost#796): what it waited for, and what it shared the engine with. A
// repository's engine may have one core, so a page is slow either because its own read is a lot of work or because
// others were under way, and only the read itself can say which.

/** A read slower than this is logged: what somebody waiting for a page notices. */
const SLOW_MS = 1_000;

/** The reads each repository's engine has from here now. In memory: its object holds them all, and they end with it. */
const underWay = new Map<number, number>();

/** `ask`, counted among `repoId`'s reads at the engine until it's answered: what it came to, and how many were there before it. */
async function counted<T>(
  repoId: number,
  ask: () => Promise<T>,
): Promise<{ readonly answer: T; readonly others: number }> {
  const others = underWay.get(repoId) ?? 0;
  underWay.set(repoId, others + 1);
  try {
    return { answer: await ask(), others };
  } finally {
    const left = (underWay.get(repoId) ?? 1) - 1;
    if (left === 0) underWay.delete(repoId);
    else underWay.set(repoId, left);
  }
}

interface SlowRead {
  readonly repoId: number;
  readonly action: string;
  readonly tookMs: number;
  /** How much of it was the engine's; 0 when a kept answer served it. */
  readonly engineMs: number;
  /** The reads of the repository at its engine as this one began there. */
  readonly others: number;
  readonly packs: number;
  /** Whether somebody signed in asked; never who. */
  readonly signedIn: boolean;
}

const slowLine = (r: SlowRead): string =>
  `code: r${String(r.repoId)} ${r.action} took ${String(r.tookMs)} ms, ${String(r.engineMs)} of it the engine's, beside ${String(r.others)} others, ${String(r.packs)} packs listed, signed ${r.signedIn ? "in" : "out"}`;

export type { SlowRead };
export { SLOW_MS, counted, slowLine };

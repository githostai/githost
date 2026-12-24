// Whether an app shown beside its files picked up a change to one of them (islands/workspace/AppView.tsx): it has when
// a picture of it came since, and otherwise its page says so.

/** The last file the page knows to have changed: one open on it, or one of its agent's. */
export interface FileChanged {
  readonly path: string;
  /** How many times one has. */
  readonly n: number;
  /** Saved on this page; otherwise the machine told of it, as of an agent's. */
  readonly here: boolean;
  /** When the page knew, by its own clock (`performance.now()`). */
  readonly at: number;
}

/** The app may have changed already as the page hears that a file saved here is in place. */
const SAVED_MS = 700;
/** The machine waits up to two seconds for a file to settle (githostd's watch.rs), so an app may show an agent's change first. */
const TOLD_MS = 3000;

/** The machine told of a change to `path`: what was just saved here is told back, and is no other change. */
export const changedThere = (
  had: FileChanged,
  path: string,
  now = performance.now(),
): FileChanged =>
  had.here && had.path === path && now - had.at < TOLD_MS
    ? had
    : { path, n: had.n + 1, here: false, at: now };

/** A picture since then may show the change. */
export const shownSince = (c: FileChanged): number =>
  c.at - (c.here ? SAVED_MS : TOLD_MS);

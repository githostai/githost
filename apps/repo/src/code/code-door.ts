// A page that shows a comparison, a commit or blame first asks this object for the repository, then for its
// branches and what goes beside them, and last for the code. With more such pages open for people who aren't
// signed in than the engine has places for (@githost/engine/visitors), the last would only be told to try again.
// So web says with the first question what the page is for, and it's told then, once it's settled that its reader
// may read the repository.
//
// In memory, by the object's storage: this object hears every reader of its repository, so its count is whole and
// costs no call and no write.
import type { DurableObjectStorage } from "@cloudflare/workers-types";
import { CHANGES, TurnedAway, opensFile } from "@githost/engine/visitors";
import type { ReadAction } from "./code.ts";

/** The reads such pages end with. */
const OF_CHANGES: ReadonlySet<string> = new Set<ReadAction>([
  "compare",
  "commit",
  "diff",
  "blame",
  "history",
]);

/** The pages let in beyond which another's read would find the line at the engine full. */
const MOST = CHANGES.working + CHANGES.waiting;
/** How long a page let in is waited for: its code read comes well within it, or it never comes. */
const COMES_MS = 3_000;

interface Door {
  /** When each page let in whose code read hasn't come yet was let in, the oldest first. */
  readonly coming: number[];
  /** Such reads being answered now. */
  reading: number;
  readonly turnedAway: TurnedAway;
}
const doors = new WeakMap<DurableObjectStorage, Door>();

function doorOf(storage: DurableObjectStorage): Door {
  const door = doors.get(storage) ?? {
    coming: [],
    reading: 0,
    turnedAway: new TurnedAway("repo"),
  };
  doors.set(storage, door);
  return door;
}

/** Whether a page of changes for somebody who isn't signed in may go on. `repo` is for the log. */
function mayEnter(
  storage: DurableObjectStorage,
  repo: string,
  now: number,
): boolean {
  const { coming, reading, turnedAway } = doorOf(storage);
  while (coming[0] !== undefined && now - coming[0] > COMES_MS) coming.shift();
  const enters = coming.length + reading < MOST;
  if (enters) coming.push(now);
  else turnedAway.add();
  turnedAway.say(repo, now);
  return enters;
}

/** `read`, an `action` for somebody who isn't signed in, counted until it's answered. */
async function throughDoor<T>(
  storage: DurableObjectStorage,
  action: string,
  limit: unknown,
  read: () => Promise<T>,
): Promise<T> {
  if (!OF_CHANGES.has(action) || opensFile(action, limit)) return await read();
  const door = doorOf(storage);
  door.coming.shift();
  door.reading++;
  try {
    return await read();
  } finally {
    door.reading--;
  }
}

export { COMES_MS, MOST, mayEnter, throughDoor };

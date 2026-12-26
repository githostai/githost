// A person's codespace's disk, kept while its container sleeps (program#474): a Cloudflare snapshot of the
// whole filesystem, taken from the running container and started again as it was, their Claude sign-in and
// the tools they installed included. ContainerDomain holds one of these per container.
//
// Who may reach it: the handle is kept in this container's own object and nowhere else. Never in an answer,
// a log, an export or a page: whoever has it could start the disk. A deleted codespace's is dropped here
// first (`forget`), so nothing in githost can start it. Its id then goes, with why it was let go of, on the instance's list of disks to
// remove (forgotten-disks.ts), as a Worker can't remove one: whoever runs the instance does, from that list.
// Forgetting it and noting that the list is owed it are one write, so none is lost between them.
//
// What was measured on Cloudflare (program#474, comment 904), and what follows from it:
// - A save stores what changed since the container *started*, not since the last save. So a session's saves
//   stand side by side, each replacing the one before, and each start puts one more under the next.
// - The disk saved is that of the save's first moment. A call that comes while one is under way is about
//   something written since, so it gets a save of its own, shared by everyone who asked meanwhile.
// - A second save at once is refused by the platform, so they take turns.
// - Starting one again restarts Cloudflare's 30 days for it.
// - Every 32nd start, the next save is the whole disk again and stands on nothing. With 2 GB it took 22 s,
//   against 2 to 7 s for the others, so nothing may put a short limit on a save. It has a long one,
//   SAVE_LIMIT_MS: without it, one that Cloudflare never answered held up every save, sleep and start after it
//   (githost/githost#882).
// - Anything in the codespace may ask for a save (agent-egress.ts), so one starts no sooner than SAVE_GAP_MS
//   after the one before it started: asked in a loop, it's a save a minute at most, never one always under way.
import { errorText } from "@githost/lib/failure-line";
import type { SyncKvStorage } from "@cloudflare/workers-types";
import type { DeletedWhy } from "@githost/lib/codespace-deleted";

/** A saved disk. `id` is what starts it: it stays in this object. */
interface Saved {
  readonly id: string;
  readonly size: number;
  /** When its save was asked for, ms: the disk is as it was a moment after. */
  readonly at: number;
}

/** What a save tells its caller: never the handle. */
interface SavedAt {
  readonly size: number;
  readonly at: number;
}

interface DiskRecord {
  readonly newest: Saved;
  /** What containers were started from, oldest first: each stands on the one before, and can't go first. */
  readonly under: readonly string[];
}

/**
 * Why a disk was let go of. `replaced`: a newer save took its place, and its codespace may well be there
 * still. Anything else is its codespace's deletion, which `why` is undefined for when nobody said why.
 */
interface LetGo {
  readonly why: "replaced" | DeletedWhy | undefined;
  /** When, ms: the newer save's, or the deletion's. */
  readonly at: number;
}

/** A disk nothing starts any more, for the list. */
interface Owed extends LetGo {
  readonly id: string;
}

interface DiskPorts {
  readonly container: {
    snapshotContainer(options?: {
      name?: string;
    }): Promise<{ readonly id: string; readonly size: number }>;
  };
  readonly kv: Pick<SyncKvStorage, "get" | "put" | "delete">;
  readonly now: () => number;
  /** Put these on the instance's list of disks to remove (LISTED_AT_ONCE at most). */
  readonly list: (disks: readonly Owed[]) => Promise<void>;
  /** The list is owed some: have `listNext` called soon. */
  readonly listSoon: () => void;
  /** Wait this long before the next save starts. */
  readonly wait: (ms: number) => Promise<void>;
}

const DISK = "disk";
/** Disks nothing starts any more, which the list hasn't been told of. */
const OWED = "disk-owed";
/** Set once the codespace is deleted: its LetGo, which a save still under way is let go of by. */
const FORGOTTEN = "disk-forgotten";
/** How many ids one step puts on the list: a write each. */
const LISTED_AT_ONCE = 20;
/** The least time from one save's start to the next's. */
const SAVE_GAP_MS = 60_000;
/**
 * How long Cloudflare has to answer a save before it's taken as failed. At the 2 GB in 22 s measured, the largest
 * disk (20 GB) takes about four minutes. Shorter than the 15 minutes an alarm may run, as a sleep waits for its save in one.
 */
const SAVE_LIMIT_MS = 10 * 60_000;

class SavedDisk {
  readonly #ports: DiskPorts;
  #saving: Promise<SavedAt> | null = null;
  #next: Promise<SavedAt> | null = null;
  /** When the last save started, ms, while this object has been in memory. */
  #started = -Infinity;
  /** How many times a save under way was let go of. */
  #lets = 0;
  /** How many starts this object has given a disk to. */
  #starts = 0;
  readonly #limitMs: number;

  constructor(ports: DiskPorts, limitMs = SAVE_LIMIT_MS) {
    this.#ports = ports;
    this.#limitMs = limitMs;
  }

  /**
   * Save the running container's disk as it is now, or later. Once this answers, a start brings it back.
   * Throws when it couldn't be saved, and the one before still stands: a container isn't stopped on that.
   */
  save(): Promise<SavedAt> {
    if (this.#next !== null) return this.#next;
    if (this.#saving === null) return this.#begin();
    const lets = this.#lets;
    this.#next = this.#saving
      .catch(() => undefined)
      .then(() => {
        this.#stillFor(lets);
        this.#next = null;
        return this.#begin();
      });
    return this.#next;
  }

  /**
   * Its container is being ended without waiting for the save under way: the next start doesn't wait for it either,
   * and one still to begin never does, as it would save the next container's disk. Answered after this, it isn't kept
   * (#keep): its container was destroyed under it, and nobody knows that such a disk is whole.
   */
  letGo(): void {
    this.#lets++;
    this.#saving = null;
    this.#next = null;
  }

  /** Throws when what was asked for before the `lets`th letting go has been let go of. */
  #stillFor(lets: number): void {
    if (lets !== this.#lets)
      throw new Error("the container was ended before its disk was saved");
  }

  #begin(): Promise<SavedAt> {
    const saving = this.#save().finally(() => {
      // One let go of may settle while another is under way.
      if (this.#saving === saving) this.#saving = null;
    });
    this.#saving = saving;
    return saving;
  }

  async #save(): Promise<SavedAt> {
    const { container, now, wait } = this.#ports;
    const gap = this.#started + SAVE_GAP_MS - now();
    const lets = this.#lets;
    if (gap > 0) await wait(gap);
    this.#stillFor(lets);
    const at = now();
    this.#started = at;
    const starts = this.#starts;
    const kept = container
      .snapshotContainer()
      .then((made) => this.#keep(made, at, starts, lets));
    const limit = Promise.withResolvers<never>();
    const timer = setTimeout(() => {
      limit.reject(new Error("Cloudflare hasn't answered the save"));
    }, this.#limitMs);
    try {
      return await Promise.race([kept, limit.promise]);
    } catch (error) {
      // Said here, whoever asked: a save that a program in the codespace asked for has nobody else to say it.
      console.error(
        JSON.stringify({
          event: "disk-save-failed",
          why: errorText(error),
          took: now() - at,
        }),
      );
      throw error;
    } finally {
      clearTimeout(timer);
    }
  }

  /**
   * Keep a disk Cloudflare has saved, asked for at `at` and after `starts` starts. One answered past its limit is
   * kept too, unless it's older than what's there (a newer save's, or a container started since) or was let go of.
   */
  #keep(
    { id, size }: { readonly id: string; readonly size: number },
    at: number,
    starts: number,
    lets: number,
  ): SavedAt {
    const { kv, now } = this.#ports;
    const forgotten = this.#forgotten();
    if (forgotten !== undefined) {
      this.#owe([id], forgotten);
      throw new Error("the codespace was deleted while its disk was saved");
    }
    const before = kv.get<DiskRecord>(DISK);
    if (
      starts !== this.#starts ||
      lets !== this.#lets ||
      (before?.newest.at ?? -Infinity) > at
    ) {
      this.#owe([id], { why: "replaced", at: now() });
      throw new Error("the disk was saved too late to be the newest");
    }
    const under = before?.under ?? [];
    kv.put(DISK, { newest: { id, size, at }, under } satisfies DiskRecord);
    // One nothing was started from has nothing standing on it, and nobody needs it any more.
    if (before !== undefined && !under.includes(before.newest.id))
      this.#owe([before.newest.id], { why: "replaced", at });
    return { size, at };
  }

  /** The newest saved disk's size and time, or undefined when there's none. */
  newest(): SavedAt | undefined {
    const newest = this.#ports.kv.get<DiskRecord>(DISK)?.newest;
    return newest === undefined
      ? undefined
      : { size: newest.size, at: newest.at };
  }

  /**
   * What the container's next start is from: its saved disk, or undefined where none was ever saved, and
   * then it's from its image. Throws for a deleted codespace, which is started from neither. Waits for a
   * save under way, which is newer, until its limit or until it's let go of. Asked as the container starts: from then on
   * this disk has another standing on it.
   */
  async startFrom(): Promise<
    { readonly containerSnapshot: { readonly id: string } } | undefined
  > {
    await (this.#next ?? this.#saving)?.catch(() => undefined);
    const { kv } = this.#ports;
    if (kv.get(FORGOTTEN) !== undefined)
      throw new Error("the codespace is deleted");
    this.#starts++;
    const disk = kv.get<DiskRecord>(DISK);
    if (disk === undefined) return undefined;
    const { id } = disk.newest;
    if (!disk.under.includes(id))
      kv.put(DISK, {
        ...disk,
        under: [...disk.under, id],
      } satisfies DiskRecord);
    return { containerSnapshot: { id } };
  }

  /** The codespace is deleted, and why where that was said: nothing starts its disk from here on. */
  forget(why: DeletedWhy | undefined): void {
    const { kv, now } = this.#ports;
    const disk = kv.get<DiskRecord>(DISK);
    const letGo: LetGo = { why, at: now() };
    // Asked again a page at a time (container-domain.ts forgetPage): the first says when.
    if (kv.get(FORGOTTEN) === undefined) kv.put(FORGOTTEN, letGo);
    kv.delete(DISK);
    if (disk === undefined) return;
    const { newest, under } = disk;
    this.#owe(
      [...under, ...(under.includes(newest.id) ? [] : [newest.id])],
      letGo,
    );
  }

  /** How the codespace was deleted, once it is. */
  #forgotten(): LetGo | undefined {
    return this.#ports.kv.get<LetGo>(FORGOTTEN);
  }

  /** What the list is owed. */
  #owed(): readonly Owed[] {
    return this.#ports.kv.get<Owed[]>(OWED) ?? [];
  }

  #owe(ids: readonly string[], { why, at }: LetGo): void {
    const { kv, listSoon } = this.#ports;
    kv.put(OWED, [
      ...this.#owed(),
      ...ids.map((id): Owed => ({ id, why, at })),
    ]);
    listSoon();
  }

  /** Whether the list is owed any. */
  owes(): boolean {
    return this.#ports.kv.get(OWED) !== undefined;
  }

  /** Put the next few on the list, and whether there are more. Throws when it couldn't: they stay owed. */
  async listNext(): Promise<boolean> {
    const { kv, list } = this.#ports;
    const next = this.#owed().slice(0, LISTED_AT_ONCE);
    if (next.length === 0) return false;
    await list(next);
    // Read afresh: more may be owed since.
    const left = this.#owed().slice(next.length);
    if (left.length > 0) {
      kv.put(OWED, left);
      return true;
    }
    kv.delete(OWED);
    return false;
  }
}

export { LISTED_AT_ONCE, SAVE_GAP_MS, SavedDisk, type Owed, type SavedAt };

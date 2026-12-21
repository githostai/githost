// A person's codespace's disk, kept while its container sleeps (program#474): a Cloudflare snapshot of the
// whole filesystem, taken from the running container and started again as it was, their Claude sign-in and
// the tools they installed included. ContainerDomain holds one of these per container.
//
// Who may reach it: the handle is kept in this container's own object and nowhere else. Never in an answer,
// a log, an export or a page: whoever has it could start the disk. A deleted codespace's is dropped here
// first (`forget`), so nothing in githost can start it, and Cloudflare's copies are removed after, one a step.
//
// What was measured on Cloudflare (program#474, comment 904), and what follows from it:
// - A save stores what changed since the container *started*, not since the last save. So a session's saves
//   stand side by side, each replacing the one before, and each start puts one more under the next.
// - One can be removed only once nothing stands on it, so they go newest first.
// - The disk saved is that of the save's first moment. A call that comes while one is under way is about
//   something written since, so it gets a save of its own, shared by everyone who asked meanwhile.
// - A second save at once is refused by the platform, so they take turns.
// - Starting one again restarts Cloudflare's 30 days for it.
import type { SyncKvStorage } from "@cloudflare/workers-types";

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

/** Cloudflare's answer to a removal: gone, or held by one that stands on it. */
type Removed = "gone" | "held";

interface DiskPorts {
  readonly container: {
    snapshotContainer(options?: {
      name?: string;
    }): Promise<{ readonly id: string; readonly size: number }>;
  };
  readonly kv: Pick<SyncKvStorage, "get" | "put" | "delete">;
  readonly now: () => number;
  /** Undefined on an instance with no token for it: Cloudflare drops each 30 days after its last start. */
  readonly remove: ((id: string) => Promise<Removed>) | undefined;
  /** There's something to remove: have `removeNext` called soon. */
  readonly removeSoon: () => void;
}

const DISK = "disk";
/** Handles to remove, in the order they can go. */
const REMOVE = "disk-remove";
const FORGOTTEN = "disk-forgotten";
/** One that couldn't be removed is tried again after this long. */
const REMOVE_AGAIN_MS = 60 * 60_000;

class SavedDisk {
  readonly #ports: DiskPorts;
  #saving: Promise<SavedAt> | null = null;
  #next: Promise<SavedAt> | null = null;

  constructor(ports: DiskPorts) {
    this.#ports = ports;
  }

  /**
   * Save the running container's disk as it is now, or later. Once this answers, a start brings it back.
   * Throws when it couldn't be saved, and the one before still stands: a container isn't stopped on that.
   */
  save(): Promise<SavedAt> {
    if (this.#next !== null) return this.#next;
    if (this.#saving === null) return this.#begin();
    this.#next = this.#saving
      .catch(() => undefined)
      .then(() => {
        this.#next = null;
        return this.#begin();
      });
    return this.#next;
  }

  #begin(): Promise<SavedAt> {
    this.#saving = this.#save().finally(() => {
      this.#saving = null;
    });
    return this.#saving;
  }

  async #save(): Promise<SavedAt> {
    const { container, kv, now } = this.#ports;
    const at = now();
    const { id, size } = await container.snapshotContainer();
    if (kv.get(FORGOTTEN) === true) {
      this.#removeLater([id]);
      throw new Error("the codespace was deleted while its disk was saved");
    }
    const before = kv.get<DiskRecord>(DISK);
    const under = before?.under ?? [];
    kv.put(DISK, { newest: { id, size, at }, under } satisfies DiskRecord);
    // One nothing was started from has nothing standing on it, and nobody needs it any more.
    if (before !== undefined && !under.includes(before.newest.id))
      this.#removeLater([before.newest.id]);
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
   * then it's from its image. Waits for a save under way, which is newer. Asked as the container starts: from
   * then on this disk has another standing on it.
   */
  async startFrom(): Promise<
    { readonly containerSnapshot: { readonly id: string } } | undefined
  > {
    await (this.#next ?? this.#saving)?.catch(() => undefined);
    const { kv } = this.#ports;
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

  /** The codespace is deleted: nothing starts its disk from here on, and Cloudflare's copies go after. */
  forget(): void {
    const { kv } = this.#ports;
    const disk = kv.get<DiskRecord>(DISK);
    kv.put(FORGOTTEN, true);
    kv.delete(DISK);
    if (disk === undefined) return;
    const { newest, under } = disk;
    this.#removeLater([
      ...(under.includes(newest.id) ? [] : [newest.id]),
      ...under.toReversed(),
    ]);
  }

  #removeLater(ids: readonly string[]): void {
    const { kv, remove, removeSoon } = this.#ports;
    if (remove === undefined) return;
    kv.put(REMOVE, [...(kv.get<string[]>(REMOVE) ?? []), ...ids]);
    removeSoon();
  }

  /** Remove one: one call to Cloudflare. In how long to call again, ms; null when there's nothing left. */
  async removeNext(): Promise<number | null> {
    const { kv, remove } = this.#ports;
    const id = kv.get<string[]>(REMOVE)?.[0];
    if (id === undefined || remove === undefined) return null;
    const removed = await remove(id).catch((error: unknown) => {
      // Cloudflare's words, never the handle.
      console.error("saved disk: not removed", String(error));
      return "held" as const;
    });
    // Read afresh: more may have been added meanwhile.
    const rest = (kv.get<string[]>(REMOVE) ?? []).filter((r) => r !== id);
    // One held goes last. What holds it may be a save this object didn't live to hear of: Cloudflare drops
    // that one after 30 days, and this one can go then.
    const left = removed === "gone" ? rest : [...rest, id];
    if (left.length === 0) kv.delete(REMOVE);
    else kv.put(REMOVE, left);
    if (removed === "held") return REMOVE_AGAIN_MS;
    return left.length === 0 ? null : 0;
  }
}

/** What removes a snapshot: Cloudflare's API, as no binding can. */
interface SnapshotsApi {
  readonly accountId: string;
  /** Containers Write, for the whole account: this Worker's alone. */
  readonly token: string;
  readonly send: (request: Request) => Promise<Response>;
}

/** Remove one snapshot (one call). One that's gone already is gone. Throws on anything else unexpected. */
async function removeSnapshot(api: SnapshotsApi, id: string): Promise<Removed> {
  const response = await api.send(
    new Request(
      `https://api.cloudflare.com/client/v4/accounts/${api.accountId}/containers/snapshots/${id}`,
      {
        method: "DELETE",
        headers: { authorization: "Bearer " + api.token },
      },
    ),
  );
  await response.body?.cancel();
  if (response.ok || response.status === 404) return "gone";
  if (response.status === 409) return "held";
  throw new Error("Cloudflare answered " + String(response.status));
}

export {
  REMOVE_AGAIN_MS,
  removeSnapshot,
  SavedDisk,
  type Removed,
  type SavedAt,
};

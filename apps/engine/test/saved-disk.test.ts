// A codespace's saved disk (saved-disk.ts), over a stand-in for Cloudflare's snapshots that keeps the rules
// measured on it (program#474, comment 904): one save at a time, each standing on what its container
// started from, and none removed while another stands on it.
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  REMOVE_AGAIN_MS,
  removeSnapshot,
  SavedDisk,
  type Removed,
} from "../src/saved-disk.ts";

const tick = (): Promise<void> => new Promise((ok) => setTimeout(ok, 1));

class Platform {
  /** Each snapshot: the disk it holds, and the one it stands on. */
  readonly kept = new Map<string, { disk: string; on: string | null }>();
  readonly stored = new Map<string, unknown>();
  /** The running container's disk, and what it started from. */
  disk = "";
  from: string | null = null;
  asked = 0;
  busy = false;
  failNext = false;
  made = 0;

  /** A new object over the same storage, as after a deploy. */
  open(): SavedDisk {
    const { stored } = this;
    return new SavedDisk({
      container: { snapshotContainer: () => this.#snapshot() },
      kv: {
        get: <T>(key: string) => structuredClone(stored.get(key)) as T,
        put: (key: string, value: unknown) => {
          stored.set(key, structuredClone(value));
        },
        delete: (key: string) => stored.delete(key),
      },
      now: () => 1_000 + this.made,
      remove: (id) => Promise.resolve(this.remove(id)),
      removeSoon: () => {
        this.asked++;
      },
    });
  }

  async #snapshot(): Promise<{ id: string; size: number }> {
    if (this.busy) throw new Error("A snapshot is already in progress");
    if (this.failNext) {
      this.failNext = false;
      throw new Error("no");
    }
    this.busy = true;
    const { disk, from } = this;
    await tick();
    this.busy = false;
    const id = "s" + String(++this.made);
    this.kept.set(id, { disk, on: from });
    return { id, size: disk.length };
  }

  remove(id: string): Removed {
    if ([...this.kept.values()].some((s) => s.on === id)) return "held";
    this.kept.delete(id);
    return "gone";
  }

  /** Stop the container and start it again, as ContainerDomain does. */
  async restart(disk: SavedDisk): Promise<void> {
    const from = await disk.startFrom();
    if (from === undefined) {
      this.disk = "image";
      this.from = null;
      return;
    }
    const kept = this.kept.get(from.containerSnapshot.id);
    assert.ok(kept !== undefined, "started from one that's gone");
    this.disk = kept.disk;
    this.from = from.containerSnapshot.id;
  }

  async removeAll(disk: SavedDisk): Promise<number | null> {
    for (;;) {
      const again = await disk.removeNext();
      if (again !== 0) return again;
    }
  }
}

void describe("a codespace's saved disk", () => {
  void it("starts from the image until one is saved, then from the newest, across a rebuilt object", async () => {
    const p = new Platform();
    const disk = p.open();
    await p.restart(disk);
    assert.equal(p.disk, "image");
    assert.equal(disk.newest(), undefined);
    p.disk = "signed in";
    await disk.save();
    p.disk = "lost when it's killed";
    await p.restart(p.open());
    assert.equal(p.disk, "signed in");
  });

  void it("gives a call made during a save one of its own, shared with those that came with it", async () => {
    const p = new Platform();
    const disk = p.open();
    p.disk = "before";
    const first = disk.save();
    p.disk = "after";
    const [second, third] = [disk.save(), disk.save()];
    await Promise.all([first, second, third]);
    assert.equal(p.made, 2);
    await p.restart(disk);
    assert.equal(p.disk, "after");
  });

  void it("keeps the one before when a save fails, and the next call saves", async () => {
    const p = new Platform();
    const disk = p.open();
    p.disk = "one";
    await disk.save();
    p.disk = "two";
    p.failNext = true;
    const [failed, waiting] = [disk.save(), disk.save()];
    await assert.rejects(failed);
    await waiting;
    await p.restart(disk);
    assert.equal(p.disk, "two");
    p.failNext = true;
    await assert.rejects(disk.save());
    await p.restart(disk);
    assert.equal(p.disk, "two");
  });

  void it("starts from a save that was under way when the start was asked for", async () => {
    const p = new Platform();
    const disk = p.open();
    p.disk = "old";
    await disk.save();
    p.disk = "new";
    const saving = disk.save();
    await p.restart(disk);
    assert.equal(p.disk, "new");
    await saving;
  });

  void it("keeps one snapshot for each start, however often it saves", async () => {
    const p = new Platform();
    const disk = p.open();
    for (let start = 0; start < 4; start++) {
      await p.restart(disk);
      for (let i = 0; i < 3; i++) await disk.save();
      assert.equal(await p.removeAll(disk), null);
      assert.equal(p.kept.size, start + 1);
    }
  });

  void it("a deleted one starts from nothing saved at once, and every copy goes, newest first", async () => {
    const p = new Platform();
    const disk = p.open();
    for (let start = 0; start < 3; start++) {
      await p.restart(disk);
      p.disk = "signed in " + String(start);
      await disk.save();
    }
    disk.forget();
    assert.equal(await disk.startFrom(), undefined);
    assert.equal(disk.newest(), undefined);
    assert.doesNotMatch(JSON.stringify(p.stored.get("disk") ?? null), /s\d/);
    assert.equal(await p.removeAll(p.open()), null);
    assert.equal(p.kept.size, 0);
  });

  void it("a save that ends after the delete is removed, never kept", async () => {
    const p = new Platform();
    const disk = p.open();
    p.disk = "signed in";
    const saving = disk.save();
    disk.forget();
    await assert.rejects(saving, /deleted/);
    assert.equal(await disk.startFrom(), undefined);
    await p.removeAll(disk);
    assert.equal(p.kept.size, 0);
  });

  void it("one held by a save nobody heard of is tried again later, and the rest still go", async () => {
    const p = new Platform();
    const disk = p.open();
    await disk.save();
    await p.restart(disk);
    // Its object was gone before the platform answered.
    p.kept.set("lost", { disk: "", on: p.from });
    await disk.save();
    disk.forget();
    assert.equal(await p.removeAll(disk), REMOVE_AGAIN_MS);
    assert.deepEqual([...p.kept.keys()], ["s1", "lost"]);
    p.kept.delete("lost");
    assert.equal(await p.removeAll(disk), null);
    assert.equal(p.kept.size, 0);
  });

  void it("asks Cloudflare to remove one by its id, and says what its answer means", async () => {
    const asked: string[] = [];
    const answering = (status: number) =>
      removeSnapshot(
        {
          accountId: "acc",
          token: "made-up",
          send: (request) => {
            asked.push(
              `${request.method} ${request.url} ${request.headers.get("authorization") ?? ""}`,
            );
            return Promise.resolve(new Response(null, { status }));
          },
        },
        "snap",
      );
    assert.equal(await answering(200), "gone");
    assert.equal(await answering(404), "gone");
    assert.equal(await answering(409), "held");
    await assert.rejects(answering(403), /403/);
    assert.equal(
      asked[0],
      "DELETE https://api.cloudflare.com/client/v4/accounts/acc/containers/snapshots/snap Bearer made-up",
    );
  });
});

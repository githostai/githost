// A codespace's saved disk (saved-disk.ts), over a stand-in for Cloudflare's snapshots that keeps the rules
// measured on it (program#474, comment 904): one save at a time, each standing on what its container
// started from, and none removed while another stands on it.
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import * as ForgottenDisks from "../src/forgotten-disks.ts";
import {
  LISTED_AT_ONCE,
  SAVE_GAP_MS,
  SavedDisk,
  type Owed,
} from "../src/saved-disk.ts";

const tick = (): Promise<void> => new Promise((ok) => setTimeout(ok, 1));

class Platform {
  /** Each snapshot: the disk it holds, and the one it stands on. */
  readonly kept = new Map<string, { disk: string; on: string | null }>();
  readonly stored = new Map<string, unknown>();
  /** The running container's disk, and what it started from. */
  disk = "";
  from: string | null = null;
  /** The instance's list of disks to remove. */
  readonly entries: Owed[] = [];

  get listed(): readonly string[] {
    return this.entries.map(({ id }) => id);
  }

  away = false;
  busy = false;
  failNext = false;
  /** Holds the next snapshot's answer until it's resolved. */
  holdNext: Promise<void> | undefined;
  made = 0;
  /** How long each save waited for the one before. */
  waited: number[] = [];
  /** The clock, which moves a millisecond each snapshot and as long as each wait. */
  clock = 1_000;

  /** A new object over the same storage, as after a deploy. */
  open(limitMs?: number): SavedDisk {
    const { stored } = this;
    const ports: ConstructorParameters<typeof SavedDisk>[0] = {
      container: { snapshotContainer: () => this.#snapshot() },
      kv: {
        get: <T>(key: string) => structuredClone(stored.get(key)) as T,
        put: (key: string, value: unknown) => {
          stored.set(key, structuredClone(value));
        },
        delete: (key: string) => stored.delete(key),
      },
      now: () => this.clock,
      list: (disks) => {
        if (this.away) return Promise.reject(new Error("not now"));
        assert.ok(disks.length <= LISTED_AT_ONCE);
        this.entries.push(...disks);
        return Promise.resolve();
      },
      listSoon: () => undefined,
      wait: (ms) => {
        this.waited.push(ms);
        this.clock += ms;
        return Promise.resolve();
      },
    };
    return new SavedDisk(ports, limitMs);
  }

  async #snapshot(): Promise<{ id: string; size: number }> {
    if (this.busy) throw new Error("A snapshot is already in progress");
    if (this.failNext) {
      this.failNext = false;
      throw new Error("no");
    }
    this.busy = true;
    const { disk, from, holdNext } = this;
    this.holdNext = undefined;
    await tick();
    await holdNext;
    this.busy = false;
    this.clock += 1;
    const id = "s" + String(++this.made);
    this.kept.set(id, { disk, on: from });
    return { id, size: disk.length };
  }

  /** What the operator's command does: only what's on the list, and only what nothing stands on. */
  removeListed(): void {
    for (const id of this.listed.toReversed())
      if (![...this.kept.values()].some((k) => k.on === id))
        this.kept.delete(id);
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

  async listAll(disk: SavedDisk): Promise<void> {
    while (await disk.listNext());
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

  void it("gives up on a save Cloudflare never answers: the one before still starts, and the next call asks again", async () => {
    const p = new Platform();
    const disk = p.open(50);
    p.disk = "one";
    await disk.save();
    p.disk = "two";
    p.holdNext = new Promise(() => undefined);
    const [silent, waiting] = [disk.save(), disk.save()];
    await assert.rejects(silent, /hasn't answered/);
    // Cloudflare refuses a second while it still has the first.
    await assert.rejects(waiting, /already in progress/);
    await p.restart(disk);
    assert.equal(p.disk, "one");
    p.busy = false;
    p.disk = "three";
    await disk.save();
    await p.restart(disk);
    assert.equal(p.disk, "three");
  });

  void it("keeps a save answered past its limit, but not over a container started since", async () => {
    for (const startedSince of [false, true]) {
      const p = new Platform();
      const disk = p.open(50);
      p.disk = "one";
      await disk.save();
      p.disk = "two";
      const held = Promise.withResolvers<void>();
      p.holdNext = held.promise;
      await assert.rejects(disk.save(), /hasn't answered/);
      if (startedSince) await p.restart(disk);
      held.resolve();
      await tick();
      await p.restart(disk);
      assert.equal(p.disk, startedSince ? "one" : "two");
      await p.listAll(disk);
      assert.deepEqual(p.listed, [startedSince ? "s2" : "s1"]);
    }
  });

  void it("doesn't wait to start for a save that was let go of, nor begins the one behind it", async () => {
    const p = new Platform();
    // Long enough never to pass here, and short enough that a start that waits for it fails soon.
    const disk = p.open(10_000);
    p.disk = "one";
    await disk.save();
    p.disk = "two";
    const held = Promise.withResolvers<void>();
    p.holdNext = held.promise;
    const [silent, behind] = [disk.save(), disk.save()];
    const settled = Promise.allSettled([silent, behind]);
    await tick();
    disk.letGo();
    await p.restart(disk);
    assert.equal(p.disk, "one");
    // The next container's own save is under way when the old one is answered: a start still waits for it.
    p.busy = false;
    p.disk = "three";
    const newer = Promise.withResolvers<void>();
    p.holdNext = newer.promise;
    const saving = disk.save();
    await tick();
    held.resolve();
    const [first, second] = await settled;
    assert.match(String(Reflect.get(first, "reason")), /too late/);
    assert.match(String(Reflect.get(second, "reason")), /was ended/);
    const restarted = p.restart(disk);
    await tick();
    assert.equal(p.disk, "three");
    assert.equal(p.from, "s1");
    newer.resolve();
    await Promise.all([saving, restarted]);
    assert.equal(p.disk, "three");
    assert.equal(p.from, "s3");
    // What was let go of goes on the list, and nothing else was saved.
    await p.listAll(disk);
    assert.deepEqual(p.listed, ["s2"]);
    assert.equal(p.made, 3);
  });

  void it("doesn't keep a save answered after it was let go of, though nothing has started since", async () => {
    const p = new Platform();
    const disk = p.open(10_000);
    p.disk = "one";
    await disk.save();
    p.disk = "cut short";
    const held = Promise.withResolvers<void>();
    p.holdNext = held.promise;
    const saving = disk.save();
    await tick();
    disk.letGo();
    held.resolve();
    await assert.rejects(saving, /too late/);
    await p.restart(disk);
    assert.equal(p.disk, "one");
    await p.listAll(disk);
    assert.deepEqual(p.listed, ["s2"]);
  });

  void it("doesn't save the next container's disk for a save let go of before it began", async () => {
    const p = new Platform();
    const disk = p.open();
    p.disk = "one";
    await disk.save();
    // It waits its turn, a minute after the one before.
    const saving = disk.save();
    disk.letGo();
    await assert.rejects(saving, /was ended/);
    assert.equal(p.made, 1);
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
      await p.listAll(disk);
      p.removeListed();
      assert.equal(p.kept.size, start + 1);
    }
  });

  void it("never lists one that could still be started, or that the running container started from", async () => {
    const p = new Platform();
    const disk = p.open();
    for (let start = 0; start < 3; start++) {
      await p.restart(disk);
      await disk.save();
      await disk.save();
      await p.listAll(disk);
      const from = p.from;
      await p.restart(disk);
      assert.ok(!p.listed.includes(p.from ?? ""));
      assert.ok(from === null || !p.listed.includes(from));
    }
  });

  void it("a deleted one is started from nothing at once, and all of it goes on the list", async () => {
    const p = new Platform();
    const disk = p.open();
    for (let start = 0; start < 3; start++) {
      await p.restart(disk);
      p.disk = "signed in " + String(start);
      await disk.save();
    }
    disk.forget("person");
    await assert.rejects(disk.startFrom(), /deleted/);
    await assert.rejects(p.open().startFrom(), /deleted/);
    assert.equal(disk.newest(), undefined);
    assert.equal(p.stored.get("disk"), undefined);
    await p.listAll(p.open());
    assert.deepEqual(
      new Set(p.entries.map(({ why }) => why)),
      new Set(["person"]),
    );
    p.removeListed();
    assert.equal(p.kept.size, 0);
  });

  void it("a save that ends after the delete goes on the list, and is never started", async () => {
    const p = new Platform();
    const disk = p.open();
    p.disk = "signed in";
    const saving = disk.save();
    disk.forget("person");
    await assert.rejects(saving, /deleted/);
    await assert.rejects(disk.startFrom(), /deleted/);
    await p.listAll(disk);
    assert.deepEqual(p.entries, [{ id: "s1", why: "person", at: 1_000 }]);
  });

  void it("says a newer save took its place, and doesn't fill in a deletion nobody gave a reason for", async () => {
    const p = new Platform();
    const disk = p.open();
    await disk.save();
    await disk.save();
    const newer = disk.newest()?.at;
    disk.forget(undefined);
    await p.listAll(disk);
    assert.deepEqual(
      p.entries.map(({ id, why }) => ({ id, why })),
      [
        { id: "s1", why: "replaced" },
        { id: "s2", why: undefined },
      ],
    );
    assert.equal(p.entries[0]?.at, newer);
  });

  void it("owes the list what it couldn't be told, a few at a time", async () => {
    const p = new Platform();
    const disk = p.open();
    const starts = LISTED_AT_ONCE * 2 + 1;
    for (let start = 0; start < starts; start++) {
      await p.restart(disk);
      await disk.save();
    }
    disk.forget("person");
    p.away = true;
    await assert.rejects(disk.listNext());
    p.away = false;
    assert.equal(await p.open().listNext(), true);
    assert.equal(p.listed.length, LISTED_AT_ONCE);
    await p.listAll(p.open());
    assert.deepEqual([...p.listed].sort(), [...p.kept.keys()].sort());
    assert.equal(await disk.listNext(), false);
  });

  void it("starts a save no sooner than a minute after the one before started", async () => {
    const p = new Platform();
    const disk = p.open();
    await disk.save();
    await disk.save();
    assert.equal(p.waited.length, 1);
    assert.ok((p.waited[0] ?? 0) > 0 && (p.waited[0] ?? 0) <= SAVE_GAP_MS);
  });

  void it("lists each by its id, with whose it was and why, and nothing that isn't one", async () => {
    const put: [string, string, Record<string, string>][] = [];
    const folders = {
      put: (
        key: string,
        value: string,
        { customMetadata }: { customMetadata: Record<string, string> },
      ) => {
        put.push([key, value, customMetadata]);
        return Promise.resolve(null);
      },
    };
    const id = "148b8771-3a9a-46b1-a253-46961c0ad477";
    const at = Date.parse("2026-12-22T10:00:00.000Z");
    const said = { at: "2026-12-22T10:00:00.000Z" };
    await ForgottenDisks.add(folders, { codespace: "cs-1", owner: 7 }, [
      { id, why: "unused", at },
      { id: "../runner-a/manifest", why: "person", at },
      { id: "", why: "person", at },
    ]);
    // One whose object knows neither says neither, rather than anything made up.
    await ForgottenDisks.add(
      folders,
      { codespace: undefined, owner: undefined },
      [{ id, why: undefined, at }],
    );
    const key = "forgotten-disks/" + id;
    assert.deepEqual(put, [
      [key, "", { codespace: "cs-1", owner: "7", why: "unused", ...said }],
      [key, "", said],
    ]);
  });
});

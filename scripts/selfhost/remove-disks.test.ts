import { strict as assert } from "node:assert";
import { describe, it } from "node:test";
import type { CfResult } from "./cf.ts";
import {
  listIn,
  parents,
  planOf,
  refusal,
  remove,
  removeForgotten,
  SETTLE_MS,
  type Forgotten,
} from "./remove-disks.ts";

const id = (c: string) =>
  `${c.repeat(8)}-${c.repeat(4)}-${c.repeat(4)}-${c.repeat(4)}-${c.repeat(12)}`;
const [A, B, C, D] = ["a", "b", "c", "d"].map(id) as [
  string,
  string,
  string,
  string,
];

const ok = (v: unknown, stderr = ""): CfResult => ({
  code: 0,
  stdout: JSON.stringify(v),
  stderr,
});
/** As cf prints Cloudflare's refusal. */
const no = (error: string, details?: unknown): CfResult => ({
  code: 1,
  stdout: "",
  stderr: `\n┌ APIError\n│ [1000] ${JSON.stringify({ error, details })}\n│ 409 Conflict · HTTP /accounts/x\n└`,
});

/** Cloudflare's saved disks, each with the one it's built on. `slow` ones take one more asking to go. */
function cloudflare(disks: Record<string, string | null>, slow: string[] = []) {
  const there = new Map(Object.entries(disks));
  const waiting = new Set(slow);
  const asked: string[] = [];
  const run = (args: string[]): Promise<CfResult> => {
    if (args[2] === "list")
      return Promise.resolve(
        ok(
          [...there].map(([i, p]) => ({ id: i, parent_snapshot_id: p })),
          "result_info: {}\n",
        ),
      );
    const one = args[3] ?? "";
    asked.push(one);
    if (!there.has(one)) return Promise.resolve(no("SNAPSHOT_NOT_FOUND"));
    const children = [...there].filter(([, p]) => p === one).map(([i]) => i);
    if (children.length > 0)
      return Promise.resolve(
        no("SNAPSHOT_HAS_CHILDREN", { child_ids: children }),
      );
    if (!waiting.delete(one)) there.delete(one);
    return Promise.resolve(ok({ id: one }));
  };
  return { run, there, asked };
}

/** Listed since the epoch, each let go of by its person. */
const listed = (...ids: string[]): Forgotten[] =>
  ids.map((i) => ({ id: i, at: 0, why: "person", said: "" }));

/** What's taken off githost's list. */
function listing() {
  const told: string[] = [];
  return {
    told,
    gone: (g: string) => {
      told.push(g);
      return Promise.resolve();
    },
  };
}

void describe("removing forgotten disks", () => {
  void it("removes a whole chain, newest first, and takes each off the list once it is gone", async () => {
    const cf = cloudflare({ [A]: null, [B]: A, [C]: B, [D]: null });
    const list = listing();
    const { ids } = await planOf(cf.run, listed(A, B, C), SETTLE_MS);
    assert.deepEqual(ids, [C, B, A]);
    const r = await remove(cf.run, list, ids);
    assert.deepEqual([...cf.there.keys()], [D]);
    assert.deepEqual(list.told.sort(), [A, B, C]);
    assert.deepEqual([r.going, r.held], [[], []]);
  });

  void it("never deletes what isn't listed, and names what's in the way", async () => {
    const cf = cloudflare({ [A]: null, [B]: A });
    const list = listing();
    const r = await remove(cf.run, list, [A]);
    assert.deepEqual([...cf.there.keys()], [A, B]);
    assert.equal(cf.asked.includes(B), false);
    assert.deepEqual(r.held, [
      { id: A, why: "SNAPSHOT_HAS_CHILDREN", on: [B] },
    ]);
    assert.deepEqual(list.told, []);
  });

  void it("doesn't call one gone while Cloudflare is still deleting it", async () => {
    const cf = cloudflare({ [A]: null });
    const never = (args: string[]) =>
      args[2] === "delete" ? Promise.resolve(ok({ id: A })) : cf.run(args);
    const list = listing();
    const r = await remove(never, list, [A]);
    assert.deepEqual([r.gone, r.going, list.told], [[], [A], []]);
  });

  void it("goes over them again when a slow one held up the one under it", async () => {
    const cf = cloudflare({ [A]: null, [B]: A }, [B]);
    const list = listing();
    const r = await remove(cf.run, list, [B, A]);
    assert.deepEqual([r.gone.sort(), r.going, r.held], [[A, B], [], []]);
  });

  void it("leaves one refused for a reason it doesn't know, and says it", async () => {
    const list = listing();
    const r = await remove(
      () => Promise.resolve({ code: 1, stdout: "", stderr: "503" }),
      list,
      [A],
    );
    assert.deepEqual(r.held, [{ id: A, why: "503", on: [] }]);
    assert.deepEqual(list.told, []);
  });

  void it("leaves one listed a moment ago, which Cloudflare may not know yet", async () => {
    const cf = cloudflare({});
    assert.deepEqual(await planOf(cf.run, listed(A), SETTLE_MS - 1), {
      ids: [],
      unsaid: [],
      lapsed: [],
    });
  });

  void it("stops when either list can't be read whole", async () => {
    const cf = cloudflare({ [A]: null });
    await assert.rejects(parents(() => Promise.resolve(ok([]))));
    await assert.rejects(planOf(cf.run, listed("--all"), SETTLE_MS));
  });

  void it("reads a refusal's reason from what cf prints", () => {
    assert.deepEqual(refusal(no("SNAPSHOT_HAS_CHILDREN", { child_ids: [B] })), {
      error: "SNAPSHOT_HAS_CHILDREN",
      children: [B],
    });
    assert.equal(refusal({ code: 1, stdout: "", stderr: "no" }), undefined);
  });
});

void describe("the list in its bucket", () => {
  const key = (i: string) => `forgotten-disks/${i}`;
  const object = (i: string) => ({
    key: key(i),
    last_modified: "1970-01-01T00:00:01.000Z",
    custom_metadata: { codespace: "cs-" + i.slice(0, 1), why: "replaced" },
  });
  const read = (i: string): Forgotten => ({
    id: i,
    at: 1000,
    why: "replaced",
    said: `codespace cs-${i.slice(0, 1)}, a newer save took its place`,
  });

  void it("reads on from the last key until nothing is left", async () => {
    const asked: string[] = [];
    const list = listIn((args) => {
      asked.push(args.join(" "));
      const after = args[args.indexOf("--start-after") + 1];
      return Promise.resolve(
        ok(
          asked.length === 1
            ? [object(A)]
            : after === key(A)
              ? [object(B)]
              : [],
        ),
      );
    }, "x-folders");
    assert.deepEqual(await list.forgotten(), [read(A), read(B)]);
    const all =
      "r2 objects list --bucket-name x-folders --prefix forgotten-disks/";
    assert.deepEqual(asked, [
      all,
      `${all} --start-after ${key(A)}`,
      `${all} --start-after ${key(B)}`,
    ]);
  });

  void it("stops when a page fails, and doesn't take the list for empty", async () => {
    let n = 0;
    const list = listIn(
      () => Promise.resolve(n++ === 0 ? ok([object(A)]) : no("INTERNAL")),
      "x-folders",
    );
    await assert.rejects(list.forgotten());
  });

  void it("takes one off, and doesn't mind that it's off already", async () => {
    const said = (stderr: string) => () =>
      Promise.resolve({ code: 1, stdout: "", stderr });
    await listIn(said("│ [10007] The specified key does not exist."), "b").gone(
      A,
    );
    await assert.rejects(listIn(said("│ [10006] No bucket."), "b").gone(A));
  });
});

void describe("a deploy's last step", () => {
  const LET_GO = {
    codespace: "cs-1",
    owner: "7",
    why: "person",
    at: "2026-12-22T10:00:00.000Z",
  };
  const SAID =
    "(codespace cs-1, of account 7, deleted by its person, 2026-12-22T10:00:00.000Z)";

  /** An instance's bucket with `entries` on its list since the epoch, each with its metadata, and Cloudflare's disks. */
  function instance(
    disks: Record<string, string | null>,
    entries: Record<string, Record<string, string> | undefined>,
  ) {
    const cf = cloudflare(disks);
    const listed = new Set(Object.keys(entries));
    const run = (args: string[]): Promise<CfResult> => {
      if (args[0] !== "r2") return cf.run(args);
      if (args[2] === "delete") {
        listed.delete((args[3] ?? "").replace("forgotten-disks/", ""));
        return Promise.resolve(ok({}));
      }
      const from = args.indexOf("--start-after");
      const after = from === -1 ? "" : (args[from + 1] ?? "");
      return Promise.resolve(
        ok(
          [...listed]
            .map((i) => ({
              key: `forgotten-disks/${i}`,
              last_modified: new Date(0).toISOString(),
              custom_metadata: entries[i],
            }))
            .filter(({ key }) => key > after),
        ),
      );
    };
    return { run, listed, there: cf.there, asked: cf.asked };
  }

  void it("removes what githost has let go of, and nothing else", async () => {
    const at = instance({ [A]: null, [B]: null }, { [A]: LET_GO });
    assert.deepEqual(await removeForgotten(at.run, "x-folders", SETTLE_MS), [
      "1 removed, 0 still being removed, 0 left.",
      `removed ${A} ${SAID}`,
    ]);
    assert.deepEqual([...at.there.keys()], [B]);
    assert.equal(at.listed.size, 0);
  });

  void it("leaves and names one that doesn't say why it was let go of, until Cloudflare has dropped it", async () => {
    const at = instance(
      { [A]: null, [B]: null, [C]: null },
      {
        [A]: undefined,
        [B]: { codespace: "cs-2" },
        [C]: { ...LET_GO, why: "a fault" },
        [D]: undefined,
      },
    );
    const lines = await removeForgotten(at.run, "x-folders", SETTLE_MS);
    assert.equal(lines[0], "0 removed, 0 still being removed, 3 left.");
    for (const i of [A, B, C])
      assert.ok(lines.some((l) => l.startsWith(`left ${i} `)));
    assert.match(lines.join("\n"), /codespace cs-2, its entry doesn't say why/);
    // Cloudflare was asked to delete none of them.
    assert.deepEqual(at.asked, []);
    assert.deepEqual([...at.listed], [A, B, C]);
  });

  void it("leaves one let go of a moment ago for the next deploy", async () => {
    const at = instance({ [A]: null }, { [A]: LET_GO });
    assert.deepEqual(await removeForgotten(at.run, "x-folders", 1), [
      "none to remove",
    ]);
    assert.deepEqual([...at.there.keys()], [A]);
  });

  void it("says what went wrong, rather than failing a deploy that's done", async () => {
    const lines = await removeForgotten(
      () => Promise.resolve({ code: 1, stdout: "", stderr: "no access" }),
      "x-folders",
      SETTLE_MS,
    );
    assert.match(lines.join("\n"), /^not finished: .*no access/);
  });
});

import { strict as assert } from "node:assert";
import { describe, it } from "node:test";
import type { CfResult } from "./cf.ts";
import {
  listIn,
  parents,
  refusal,
  remove,
  removeForgotten,
  SETTLE_MS,
  toRemove,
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

/** githost's list, and what's taken off it. */
function listing(...ids: string[]) {
  const told: string[] = [];
  return {
    told,
    forgotten: () => Promise.resolve(ids.map((i) => ({ id: i, at: 0 }))),
    gone: (g: string) => {
      told.push(g);
      return Promise.resolve();
    },
  };
}

void describe("removing forgotten disks", () => {
  void it("removes a whole chain, newest first, and takes each off the list once it is gone", async () => {
    const cf = cloudflare({ [A]: null, [B]: A, [C]: B, [D]: null });
    const list = listing(A, B, C);
    const ids = await toRemove(cf.run, list, SETTLE_MS);
    assert.deepEqual(ids, [C, B, A]);
    const r = await remove(cf.run, list, ids);
    assert.deepEqual([...cf.there.keys()], [D]);
    assert.deepEqual(list.told.sort(), [A, B, C]);
    assert.deepEqual([r.going, r.held], [[], []]);
  });

  void it("never deletes what isn't listed, and names what's in the way", async () => {
    const cf = cloudflare({ [A]: null, [B]: A });
    const list = listing(A);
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
    const list = listing(A);
    const r = await remove(never, list, [A]);
    assert.deepEqual([r.gone, r.going, list.told], [[], [A], []]);
  });

  void it("goes over them again when a slow one held up the one under it", async () => {
    const cf = cloudflare({ [A]: null, [B]: A }, [B]);
    const list = listing(A, B);
    const r = await remove(cf.run, list, [B, A]);
    assert.deepEqual([r.gone.sort(), r.going, r.held], [[A, B], [], []]);
  });

  void it("leaves one refused for a reason it doesn't know, and says it", async () => {
    const list = listing(A);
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
    assert.deepEqual(await toRemove(cf.run, listing(A), SETTLE_MS - 1), []);
  });

  void it("stops when either list can't be read whole", async () => {
    const cf = cloudflare({ [A]: null });
    await assert.rejects(
      toRemove(
        cf.run,
        { forgotten: () => Promise.reject(new Error("500")) },
        SETTLE_MS,
      ),
    );
    await assert.rejects(parents(() => Promise.resolve(ok([]))));
    await assert.rejects(toRemove(cf.run, listing("--all"), SETTLE_MS));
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
    assert.deepEqual(await list.forgotten(), [
      { id: A, at: 1000 },
      { id: B, at: 1000 },
    ]);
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
  /** An instance's bucket with `ids` on its list since the epoch, and Cloudflare's disks. */
  function instance(disks: Record<string, string | null>, ...ids: string[]) {
    const cf = cloudflare(disks);
    const listed = new Set(ids);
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
            }))
            .filter(({ key }) => key > after),
        ),
      );
    };
    return { run, listed, there: cf.there };
  }

  void it("removes what githost has let go of, and nothing else", async () => {
    const at = instance({ [A]: null, [B]: null }, A);
    assert.deepEqual(await removeForgotten(at.run, "x-folders", SETTLE_MS), [
      "1 removed, 0 still being removed, 0 left.",
      `removed ${A}`,
    ]);
    assert.deepEqual([...at.there.keys()], [B]);
    assert.equal(at.listed.size, 0);
  });

  void it("leaves one let go of a moment ago for the next deploy", async () => {
    const at = instance({ [A]: null }, A);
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

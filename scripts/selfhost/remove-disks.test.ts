import { strict as assert } from "node:assert";
import { describe, it } from "node:test";
import type { CfResult } from "./cf.ts";
import {
  githostAt,
  parents,
  refusal,
  remove,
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

/** githost's list, and what it's told is gone. */
function listing(...ids: string[]) {
  const told: string[] = [];
  return {
    told,
    forgotten: () => Promise.resolve(ids.map((i) => ({ id: i, at: 0 }))),
    gone: (g: string[]) => {
      told.push(...g);
      return Promise.resolve();
    },
  };
}

void describe("removing forgotten disks", () => {
  void it("removes a whole chain, newest first, and tells githost once each is gone", async () => {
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

void it("reads every page of githost's list, and tells it what's gone", async () => {
  const asked: string[] = [];
  const g = githostAt("https://h/", "t", (url, init) => {
    const at = url instanceof Request ? url.url : url.toString();
    asked.push(`${init?.method ?? "GET"} ${at}`);
    if (init?.method === "POST")
      return Promise.resolve(new Response(null, { status: 204 }));
    return Promise.resolve(
      Response.json(
        at.includes("cursor")
          ? { disks: [{ id: B, at: 2 }], next: null }
          : { disks: [{ id: A, at: 1 }], next: "p 2" },
      ),
    );
  });
  assert.deepEqual(
    (await g.forgotten()).map((d) => d.id),
    [A, B],
  );
  await g.gone([A]);
  assert.deepEqual(asked, [
    "GET https://h/api/admin/forgotten-disks",
    "GET https://h/api/admin/forgotten-disks?cursor=p%202",
    "POST https://h/api/admin/forgotten-disks/gone",
  ]);
});

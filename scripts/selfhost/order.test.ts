import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { Role, WorkerSpec } from "../../config/workers.ts";
import { DEPLOYED } from "../../config/workers.ts";
import { afterFirst, against, deployOrder, first } from "./order.ts";

/** A real Worker's spec with its bindings replaced. */
function spec(role: Role, binds: WorkerSpec["binds"]): WorkerSpec {
  const w = DEPLOYED.find((x) => x.role === role);
  if (w === undefined) throw new Error(`no Worker ${role}`);
  return { ...w, binds };
}

void it("leaves out the Worker for people's apps, which an instance without a domain for them has no use for", () => {
  assert.deepEqual(deployOrder().toSorted(), [
    "api",
    "auth",
    "engine",
    "git",
    "hooks",
    "mcp",
    "repo",
    "web",
  ]);
});

void describe("deployOrder", () => {
  void it("puts each Worker after what it binds, but by an edge against the order", () => {
    const order = deployOrder();
    for (const w of DEPLOYED)
      for (const e of w.binds)
        if (e.against !== true && (e.mode ?? "production") === "production")
          assert.ok(
            order.indexOf(e.to) < order.indexOf(w.role),
            `${w.role} after ${e.to}`,
          );
    assert.equal(order.length, DEPLOYED.length);
  });

  void it("still refuses a cycle that isn't marked", () => {
    assert.throws(
      () =>
        deployOrder([
          spec("web", [{ to: "mcp", classes: [] }]),
          spec("mcp", [{ to: "web", classes: [] }]),
        ]),
      /binding cycle/,
    );
  });
});

void describe("first", () => {
  void it("has hooks and engine up first without the edge only when api isn't live, and they're in the deploy", () => {
    assert.deepEqual(against(), [
      { role: "hooks", to: "api" },
      { role: "engine", to: "api" },
    ]);
    const all = deployOrder();
    assert.deepEqual(
      first(all, () => false),
      ["hooks", "engine"],
    );
    assert.deepEqual(
      first(all, (r) => r === "api"),
      [],
    );
    assert.deepEqual(
      first(["web"], () => false),
      [],
    );
  });

  void it("after their first upload, uploads each again with the edge once api is up", () => {
    const order = deployOrder();
    const again = afterFirst(order, ["hooks", "engine"]);
    assert.equal(again.length, order.length);
    for (const role of ["hooks", "engine"] as const)
      assert.ok(again.indexOf(role) > again.indexOf("api"), role);
    assert.deepEqual(afterFirst(order, []), order);
  });
});

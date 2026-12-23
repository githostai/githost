import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { Role, WorkerSpec } from "../../config/workers.ts";
import { DEPLOYED } from "../../config/workers.ts";
import { against, deployOrder, uploads } from "./order.ts";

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

void describe("uploads", () => {
  const order = deployOrder();

  void it("on a fresh instance, binds only what's already up, at every upload, and ends with every Worker whole", () => {
    const up = new Set<Role>();
    const whole = new Map<Role, boolean>();
    for (const { role, without } of uploads(order, () => false)) {
      for (const e of DEPLOYED.find((w) => w.role === role)?.binds ?? [])
        if (
          (e.mode ?? "production") === "production" &&
          !(without && e.against === true)
        )
          assert.ok(up.has(e.to), `${role} binds ${e.to}, which isn't up`);
      up.add(role);
      whole.set(role, !without);
    }
    assert.deepEqual([...whole.keys()].toSorted(), order.toSorted());
    assert.ok([...whole.values()].every(Boolean));
  });

  void it("puts hooks and repo up twice there, and once where api and auth are live", () => {
    assert.deepEqual(against(), [
      { role: "repo", to: "auth" },
      { role: "hooks", to: "api" },
    ]);
    const twice = (isLive: (role: Role) => boolean): Role[] =>
      uploads(order, isLive)
        .filter((u) => u.without)
        .map((u) => u.role)
        .toSorted();
    assert.deepEqual(
      twice(() => false),
      ["hooks", "repo"],
    );
    assert.deepEqual(
      twice((r) => r === "api"),
      ["repo"],
    );
    assert.deepEqual(
      uploads(order, () => true),
      order.map((role) => ({ role, without: false })),
    );
    assert.deepEqual(
      uploads(["web"], () => false),
      [{ role: "web", without: false }],
    );
  });
});

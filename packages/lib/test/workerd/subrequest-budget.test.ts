// src/subrequest-budget.ts on a real Durable Object: a stub's own RPC method, called through the
// counting wrapper as api and mcp call LimitDomain's, reaches the object and is counted once.
import { env } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { Budget, budgeted } from "../../src/subrequest-budget.ts";

describe("the subrequest budget on an RPC stub", () => {
  it("calls the object's own method and counts it once", async () => {
    const budget = new Budget(10);
    const counted = budgeted({ objects: env.LIB_TEST_OBJECT }, budget);
    const stub = counted.objects.getByName("budgeted-rpc");
    expect(budget.used).toBe(0);
    expect(await stub.next(41)).toBe(42);
    expect(budget.used).toBe(1);
  });
});

describe("what a budget says was spent", () => {
  it("counts each call by the binding it went through", async () => {
    const budget = new Budget(10);
    const counted = budgeted(
      { objects: env.LIB_TEST_OBJECT, name: "n" },
      budget,
    );
    await counted.objects.getByName("spent-a").next(1);
    await counted.objects.getByName("spent-b").next(2);
    expect(budget.spent()).toEqual({ objects: 2 });
    expect(budget.used).toBe(2);
  });
});

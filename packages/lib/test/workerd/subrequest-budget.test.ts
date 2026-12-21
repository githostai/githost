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

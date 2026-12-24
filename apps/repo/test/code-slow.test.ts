// What a slow code read's log line says (code-slow.ts, githost#796).
import { describe, expect, it } from "vitest";
import { counted, slowLine } from "../src/code/code-slow.ts";

describe("a slow read's line", () => {
  it("counts the reads of its own repository that were at the engine before it, failed ones until they end", async () => {
    const ends: (() => void)[] = [];
    const waits = (): Promise<string> =>
      new Promise((resolve) => {
        ends.push(() => {
          resolve("read");
        });
      });
    const first = counted(1, waits);
    const second = counted(1, waits);
    const elsewhere = counted(2, waits);
    await expect(
      counted(1, () => Promise.reject(new Error("the engine is gone"))),
    ).rejects.toThrow("the engine is gone");
    const third = counted(1, waits);
    for (const end of ends) end();
    expect(await first).toEqual({ answer: "read", others: 0 });
    expect((await second).others).toBe(1);
    expect((await elsewhere).others).toBe(0);
    expect((await third).others).toBe(2);
    expect((await counted(1, () => Promise.resolve("x"))).others).toBe(0);
  });

  it("says what it waited for and beside how many, and never who asked", () => {
    expect(
      slowLine({
        repoId: 23,
        action: "highlight",
        tookMs: 2300,
        engineMs: 2280,
        others: 7,
        packs: 12,
        signedIn: false,
      }),
    ).toBe(
      "code: r23 highlight took 2300 ms, 2280 of it the engine's, beside 7 others, 12 packs listed, signed out",
    );
  });
});

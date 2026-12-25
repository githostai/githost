// A call the engine died with is made once more (repo/engine-cut.ts), and no other failure is.
import { ENGINE_CUT_TYPE } from "@githost/engine/contract";
import { HttpError } from "@githost/lib/http-error";
import { describe, expect, it } from "vitest";
import { onceMore } from "../src/repo/engine-cut.ts";

const cut = (): HttpError =>
  new HttpError({ status: 503, type: ENGINE_CUT_TYPE, message: "stopped" });

/** `onceMore` on a call that fails with each of `failures` in turn, then answers 7. */
async function made(
  failures: readonly Error[],
): Promise<{ calls: number; answer: unknown }> {
  let calls = 0;
  const answer = await onceMore(
    "merge",
    () => {
      const failure = failures[calls++];
      return failure === undefined
        ? Promise.resolve(7)
        : Promise.reject(failure);
    },
    1,
  ).catch((e: unknown) => e);
  return { calls, answer };
}

describe("onceMore", () => {
  it("asks again when the engine stopped, or the connection was lost", async () => {
    expect(await made([cut()])).toEqual({ calls: 2, answer: 7 });
    expect(await made([new Error("Network connection lost.")])).toEqual({
      calls: 2,
      answer: 7,
    });
  });

  it("asks once more only, and passes the second cut on", async () => {
    const second = cut();
    const { calls, answer } = await made([cut(), second]);
    expect(calls).toBe(2);
    expect(answer).toBe(second);
  });

  it("passes any other failure on at once", async () => {
    for (const e of [
      new Error("a bug"),
      new HttpError({ status: 502, type: "engine", message: "engine: merge" }),
      new HttpError({ status: 503, type: "engine-slow", message: "slow" }),
    ])
      expect(await made([e])).toEqual({ calls: 1, answer: e });
  });
});

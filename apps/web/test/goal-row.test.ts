// What Done and Not yet send of the questions named beside them (src/lib/account/goal-row.ts, githost/githost#1075).
import assert from "node:assert/strict";
import { test } from "node:test";
import type { Services } from "../src/lib/services/request.ts";
import "./as-built.ts";

const { goalAnswer } = await import("../src/lib/account/goal-row.ts");

/** The body the agent's Account gets as `verdict` is pressed on a form that named `ends`. */
async function sent(
  verdict: string,
  ends: readonly string[],
): Promise<unknown> {
  const got: unknown[] = [];
  const s: Partial<Record<keyof Services, unknown>> = {
    env: () =>
      Promise.resolve({
        AccountDomain: {
          getByName: () => ({
            fetch: (_url: string, init: { body: string }) => {
              got.push(JSON.parse(init.body));
              return Promise.resolve(Response.json({}, { status: 201 }));
            },
          }),
        },
      }),
    withSeal: (call: (on: string) => Promise<unknown>) => call("seal"),
    budget: { spend: () => undefined },
  };
  const form = new FormData();
  for (const [name, value] of [
    ["action", "goal-call"],
    ["agent", "7"],
    ["login", "ada/scout"],
    ["verdict", verdict],
    ["reason", "It counts them."],
    ["version", "3"],
    ...ends.map((id) => ["ends", id] as const),
  ] as const)
    form.append(name, value);
  const url = new URL("https://githost.test/agents/ada/scout");
  const came = await goalAnswer(s as Services, form, url, () => "/back");
  assert.ok(came !== null && "redirect" in came);
  return got[0];
}

void test("Done sends the questions its form named, and Not yet none", async () => {
  const words = { reason: "It counts them.", version: 3 };
  assert.deepEqual(await sent("done", ["q1", "q2"]), {
    verdict: "done",
    ...words,
    questions: ["q1", "q2"],
  });
  assert.deepEqual(await sent("done", []), {
    verdict: "done",
    ...words,
    questions: [],
  });
  assert.deepEqual(await sent("not_yet", ["q1"]), {
    verdict: "not_yet",
    ...words,
    questions: [],
  });
});

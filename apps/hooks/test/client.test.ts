// The client: a 200 that is an answer passes as it is; anything else is a call that didn't run.
import { deepStrictEqual } from "node:assert/strict";
import { describe, it } from "node:test";
import { judge, register, type HooksService } from "../src/client.ts";

const MOD = { file: "triage.ts", bundle: "b", code: "" };

function service(
  answer: (path: string, body: unknown) => Response | Promise<Response>,
): HooksService & { paths: string[] } {
  const paths: string[] = [];
  return {
    paths,
    fetch: async (input, init) => {
      const url = new URL(input);
      paths.push(url.pathname);
      return answer(url.pathname, JSON.parse(init.body));
    },
  };
}

void describe("the hooks client", () => {
  void it("posts to its route and passes an answer through", async () => {
    const answers = [
      { ran: true, result: { hooks: [] }, ms: 3 },
      { ran: true, result: { error: "no register" }, ms: 2 },
    ];
    const s = service(() => Response.json(answers));
    const mods = [MOD, { ...MOD, file: "stale.ts" }];
    deepStrictEqual(await register(s, { key: "r", mods }), answers);
    deepStrictEqual(s.paths, ["/register"]);
  });

  void it("says why a call didn't run as it was told", async () => {
    const off = {
      ran: false,
      why: "timeout",
      message: "the hook ran past its wall clock",
      ms: 5000,
    };
    deepStrictEqual(
      await judge(
        service(() => Response.json([off])),
        {
          key: "r",
          mods: [
            {
              ...MOD,
              input: { pusher: { name: "a", kind: "user" }, refs: [] },
            },
          ],
        },
      ),
      [off],
    );
  });

  void it("makes a non-answer, an error status or a failed transport a call that threw", async () => {
    const mod = {
      ...MOD,
      input: { pusher: { name: "a", kind: "user" }, refs: [] },
    };
    const input = { key: "r", mods: [mod, { ...mod, file: "stale.ts" }] };
    for (const s of [
      service(() => Response.json({ nonsense: true })),
      // Fewer answers than mods.
      service(() => Response.json([{ ran: true, result: [], ms: 1 }])),
      service(() => Response.json({ message: "bad" }, { status: 400 })),
      service(() => Promise.reject(new Error("connection reset"))),
    ]) {
      const answers = await judge(s, input);
      deepStrictEqual(
        answers.map((a) => (a.ran ? "ran" : a.why)),
        ["threw", "threw"],
      );
    }
  });
});

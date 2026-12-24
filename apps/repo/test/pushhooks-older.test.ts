// What the mods' client answers when a repository's object is still on deploy 61, as some are for a few minutes after
// deploy 62. It goes with what it tests, in the deploy after (githost#931).
import { expect, it } from "vitest";
import * as PushHooksClient from "../src/pushhooks/pushhooks-client.ts";

it("lists no last refusal where the repository's object keeps none, and what's kept otherwise", async () => {
  const older = {
    mods: [],
    runs: [],
    stopped: [],
    failed: [],
    schedules: [],
    limit: 30,
  };
  const list = (answer: object) =>
    PushHooksClient.listPushHooks(
      {
        RepoDomain: {
          getByName: () => ({
            fetch: () => Promise.resolve(Response.json(answer)),
          }),
        },
        token: undefined,
      },
      1,
      {},
    );
  expect(await list(older)).toEqual({ ...older, refused: [] });
  const refused = [{ hook: "small/small", outcome: "refuse" }];
  expect(await list({ ...older, refused })).toEqual({ ...older, refused });
});

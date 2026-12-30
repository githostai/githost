// The engine's calls on a container's claim, each made to api as the engine makes it (fixtures/engine-calls.ts): its
// claim has to reach auth, at a route that takes it. judged-setup.ts fails the test where auth would refuse it.
import { beforeEach, describe, expect, it } from "vitest";
import { ENGINE_CALLS, askedAt } from "./fixtures/engine-calls.ts";
import { engineClaim, fakeWorld, runnerSeal } from "./fakes.ts";
import { call } from "./http.ts";

const OWNER = 9;
const AGENT = 77;
const RUNNER = "rn-1";
let seal = "";
beforeEach(async () => {
  seal = await runnerSeal(RUNNER, OWNER);
});

describe("the engine's calls for a container", () => {
  for (const { route, from, body, inCodespace } of ENGINE_CALLS)
    for (const purpose of from)
      it(`${route} is asked of auth on its ${purpose} claim`, async () => {
        const mine = purpose === "container";
        const claim =
          "Bearer " + (await engineClaim(purpose, mine ? AGENT : OWNER));
        const world = fakeWorld({
          account: (s) =>
            s.authorization === claim
              ? {
                  status: 200,
                  body: {
                    seal,
                    runner: RUNNER,
                    ownerId: OWNER,
                    createdBy: OWNER,
                    may: false,
                  },
                }
              : undefined,
        });
        const { method, path } = askedAt(route);
        const sends = mine ? body : (inCodespace ?? body);
        await call(world, method, path, {
          auth: claim,
          headers: {
            "x-githost-owner": String(OWNER),
            ...(mine ? {} : { "x-githost-codespace": RUNNER }),
          },
          ...(sends === undefined ? {} : { body: sends }),
        });
        expect(
          world.sent
            .filter(({ authorization }) => authorization === claim)
            .map(({ to }) => to),
        ).toContain("account");
      });
});

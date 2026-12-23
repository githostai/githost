// What the Tenant's client answers when the Tenant is still on the version before this one, as some are for a
// few minutes after a deploy: Home's read without what there is to try, which deploy 57 didn't send.

import { describe, expect, it } from "vitest";
import * as TenantClient from "../src/tenant/tenant-client.ts";

const home = (answer: unknown) =>
  TenantClient.home(
    {
      TenantDomain: {
        getByName: () => ({
          fetch: () => Promise.resolve(Response.json(answer)),
        }),
      },
      token: undefined,
    },
    { tenantId: 1 },
    [0],
    0,
  );

describe("a Tenant on the version before", () => {
  it("has nothing to try", async () => {
    const answer = { spend: {}, done: { closed: [], more: false } };
    expect(await home(answer)).toEqual({
      ...answer,
      toTry: { offers: [], more: false },
      machines: { period: "", usedMicros: 0 },
    });
  });

  it("isn't read for one day's spend, which it answers for every day", async () => {
    const answer = (days: readonly number[]) => ({
      team: { microUsd: 3, days: [1, 2] },
      since: 1,
      agents: [{ accountId: 2, microUsd: 3, days, below: 0, on: [] }],
      goals: [],
    });
    const read = (days: readonly number[], of?: number) =>
      TenantClient.spent(
        {
          TenantDomain: {
            getByName: () => ({
              fetch: () => Promise.resolve(Response.json(answer(days))),
            }),
          },
          token: undefined,
        },
        { tenantId: 1 },
        [0, 1, 2],
        of,
      );
    await expect(read([1, 2], 1)).rejects.toMatchObject({ status: 503 });
    // Nor does it say how many agents spent.
    expect(await read([2], 1)).toEqual({ ...answer([2]), agentsCount: null });
    expect(await read([1, 2])).toEqual({
      ...answer([1, 2]),
      agentsCount: null,
    });
  });

  it("keeps what this version sends", async () => {
    const answer = {
      spend: {},
      done: {},
      toTry: { offers: [], more: true },
      machines: { period: "2026-12", usedMicros: 5 },
    };
    expect(await home(answer)).toEqual(answer);
  });
});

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

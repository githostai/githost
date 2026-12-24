// What a client answers when the object it asked is still on the version before this one, as some are for a few
// minutes after a deploy (githost#931).

import { describe, expect, it } from "vitest";
import * as MergeClient from "../src/merge/merge-client.ts";
import * as RepoClient from "../src/repo/repo-client.ts";
import * as TenantClient from "../src/tenant/tenant-client.ts";

/** An object that answers every call with `answer`. */
const answering = (answer: unknown) => ({
  getByName: () => ({ fetch: () => Promise.resolve(Response.json(answer)) }),
});

describe("a repository on the version before", () => {
  it("hasn't said whether an approval merges, or what its base changed since it was read", async () => {
    const read = (answer: unknown) =>
      MergeClient.readMergeBox(
        { RepoDomain: answering(answer), token: undefined },
        1,
        2,
      );
    const box = { canMerge: false };
    expect(await read(box)).toEqual({
      ...box,
      approvalMerges: false,
      baseSince: null,
    });
    const said = { ...box, approvalMerges: true, baseSince: null };
    expect(await read(said)).toEqual(said);
  });
});

describe("a repository's size, from one on the version before", () => {
  it("is 0, as it was there, and its own once it says one (githost#44)", async () => {
    const read = async (repo: object) =>
      (
        await RepoClient.get(
          { RepoDomain: answering({ repo }), token: undefined },
          1,
        )
      ).repo;
    expect(await read({ repoId: 1 })).toEqual({ repoId: 1, gitBytes: 0 });
    expect(await read({ repoId: 1, gitBytes: 9 })).toEqual({
      repoId: 1,
      gitBytes: 9,
    });
  });
});

describe("an owner's agents, from a Tenant on the version before", () => {
  it("doesn't say what one that has said nothing opened (githost/program#474)", async () => {
    const read = (led: object) =>
      TenantClient.agentsSaid(
        { TenantDomain: answering({ said: {}, led }), token: undefined },
        { tenantId: 1 },
        { creatorId: null, limit: 1 },
      );
    const led = { agents: [], more: false, quiet: 0, away: [] };
    expect((await read(led)).led).toEqual({
      ...led,
      opened: [],
      quietIds: [],
      whole: false,
      teams: [],
    });
    const said = {
      ...led,
      opened: [{ accountId: 5, number: 2 }],
      quietIds: [6],
      whole: true,
      teams: [{ accountId: 5, working: null }],
    };
    expect((await read(said)).led).toEqual(said);
  });
});

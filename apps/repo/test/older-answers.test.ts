// What the Tenant's client answers when the Tenant is still on the version before this one, as some are for a
// few minutes after a deploy: Home's read without what there is to try, which deploy 57 didn't send.

import { describe, expect, it } from "vitest";
import * as TenantClient from "../src/tenant/tenant-client.ts";

/** A Tenant that answers every call with `answer`. */
const answering = (answer: unknown) => ({
  TenantDomain: {
    getByName: () => ({
      fetch: () => Promise.resolve(Response.json(answer)),
    }),
  },
  token: undefined,
});
const home = (answer: unknown) =>
  TenantClient.home(answering(answer), { tenantId: 1 }, [0], 0);

describe("a Tenant on the version before", () => {
  it("has nothing to try", async () => {
    const answer = { spend: {}, done: { closed: [], more: false } };
    expect(await home(answer)).toEqual({
      ...answer,
      toTry: { offers: [], more: false },
      machines: { period: "", usedMicros: 0 },
    });
  });

  it("doesn't know what an audited key is called", async () => {
    const page = await TenantClient.auditLog(
      answering({ entries: [{ seq: 2 }, { seq: 1, key: "CI" }], next: null }),
      { tenantId: 1 },
      { before: null, limit: 30, what: null, why: null },
    );
    expect(page.entries).toEqual([
      { seq: 2, key: null },
      { seq: 1, key: "CI" },
    ]);
  });

  it("hasn't said which keys an agent has through its repositories", async () => {
    const uses = { accounts: [], moreAccounts: false, repos: [], next: null };
    const read = (answer: unknown) =>
      TenantClient.agentKeyUses(answering(answer), { tenantId: 1 }, 2);
    expect(await read(uses)).toEqual({ ...uses, through: null });
    const said = { ...uses, through: { keys: [], more: false } };
    expect(await read(said)).toEqual(said);
  });

  it("hasn't said which of an agent's repositories are public, or where its role may be changed", async () => {
    const read = (repos: readonly unknown[]) =>
      TenantClient.agentRepos(
        answering({ every: null, repos, next: null }),
        { tenantId: 1 },
        { accountId: 2, after: null, limit: 30 },
      );
    const said = { repoId: 2, isPublic: true, mayChange: true };
    expect((await read([{ repoId: 1 }, said])).repos).toEqual([
      { repoId: 1, isPublic: false, mayChange: false },
      said,
    ]);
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
    expect(await read([2], 1)).toEqual(answer([2]));
    expect(await read([1, 2])).toEqual(answer([1, 2]));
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

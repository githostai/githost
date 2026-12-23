// What a client answers when the object it asked is still on the version before this one, as some are for a few
// minutes after a deploy (githost#931).

import { describe, expect, it } from "vitest";
import * as InboxClient from "../src/inbox/inbox-client.ts";
import * as TenantClient from "../src/tenant/tenant-client.ts";

/** An object that answers every call with `answer`. */
const answering = (answer: unknown) => ({
  getByName: () => ({ fetch: () => Promise.resolve(Response.json(answer)) }),
});

/** A Tenant that does. */
const tenant = (answer: unknown) => ({
  TenantDomain: answering(answer),
  token: undefined,
});

describe("a Tenant on the version before", () => {
  it("doesn't know what an audited key is called", async () => {
    const page = await TenantClient.auditLog(
      tenant({ entries: [{ seq: 2 }, { seq: 1, key: "CI" }], next: null }),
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
      TenantClient.agentKeyUses(tenant(answer), { tenantId: 1 }, 2);
    expect(await read(uses)).toEqual({ ...uses, through: null });
    const said = { ...uses, through: { keys: [], more: false } };
    expect(await read(said)).toEqual(said);
  });

  it("hasn't said which of an agent's repositories are public, or where its role may be changed", async () => {
    const read = (repos: readonly unknown[]) =>
      TenantClient.agentRepos(
        tenant({ every: null, repos, next: null }),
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
      TenantClient.spent(tenant(answer(days)), { tenantId: 1 }, [0, 1, 2], of);
    await expect(read([1, 2], 1)).rejects.toMatchObject({ status: 503 });
    // Nor does it say how many agents spent, or when each last did.
    const filled = (days: readonly number[]) => ({
      ...answer(days),
      agents: answer(days).agents.map((a) => ({ ...a, lastAt: null })),
      agentsCount: null,
    });
    expect(await read([2], 1)).toEqual(filled([2]));
    expect(await read([1, 2])).toEqual(filled([1, 2]));
  });
});

describe("a person's Inbox on the version before", () => {
  const inbox = (answer: unknown) => ({
    InboxDomain: answering(answer),
    token: undefined,
  });
  const ref = { accountId: 1 };
  const said = { by: 5, passages: ["@ann which one?"] };
  const wrote = { what: "comment", id: 9 };

  it("doesn't say when they answered a message (githost#953)", async () => {
    const m = { id: "m", text: "Which?" };
    expect(
      await InboxClient.asked(
        inbox({ asked: [], messages: [m] }),
        ref,
        [],
        ["m"],
      ),
    ).toEqual({ asked: [], messages: [{ ...m, answeredAt: null }] });
  });

  it("doesn't say what step an agent asks to take (githost#918)", async () => {
    const mentions = [{ ...said, wrote }];
    expect(
      await InboxClient.ready(
        inbox({ groups: [{ asks: [{ mentions }] }], more: false }),
        ref,
      ),
    ).toEqual({ groups: [{ asks: [{ step: null, mentions }] }], more: false });
  });

  it("keeps what this version sends", async () => {
    const mentions = [{ ...said, wrote }];
    const asked = {
      asked: [{ mentions, over: { at: 1, answered: true } }],
      messages: [{ id: "m", text: "Which?", answeredAt: 4 }],
    };
    expect(await InboxClient.asked(inbox(asked), ref, [], ["m"])).toEqual(
      asked,
    );
    const ready = {
      groups: [
        {
          asks: [
            {
              step: { wants: "run a command", what: "make", waits: false },
              mentions,
            },
          ],
        },
      ],
      more: true,
      mentioned: [3],
    };
    expect(await InboxClient.ready(inbox(ready), ref)).toEqual(ready);
  });
});

describe("an agent's timeline, from a Tenant on the version before", () => {
  const read = (events: readonly unknown[]) =>
    TenantClient.agentTimeline(
      { TenantDomain: answering({ events, next: null }), token: undefined },
      { tenantId: 1 },
      {
        accountId: 5,
        with: null,
        kinds: ["message", "status"],
        steering: false,
        before: null,
        limit: 10,
      },
    );

  it("doesn't say which message asked, and keeps what this version sends (githost#953)", async () => {
    const status = { kind: "status", id: "s1" };
    const message = { kind: "message", id: "m1" };
    expect((await read([status, message])).events).toEqual([
      status,
      { ...message, question: null },
    ]);
    const asked = { ...message, question: "q" };
    expect((await read([asked])).events).toEqual([asked]);
  });
});

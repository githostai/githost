// What a client answers when the object it asked is still on the version before this one, as some are for a few
// minutes after a deploy (githost#931).

import { describe, expect, it } from "vitest";
import * as InboxClient from "../src/inbox/inbox-client.ts";
import * as MergeClient from "../src/merge/merge-client.ts";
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

describe("a Tenant on the version before", () => {
  it("answers everybody's entries when asked for one agent's, and only that agent's are shown", async () => {
    const of = (seq: number, by: unknown) => ({
      seq,
      entry: { by },
      key: null,
    });
    const page = await TenantClient.auditLog(
      tenant({
        entries: [of(3, { id: 5 }), of(2, null), of(1, { id: 6 })],
        next: 1,
      }),
      { tenantId: 1 },
      { before: null, limit: 30, by: 6, what: null, why: null },
    );
    expect(page).toEqual({ entries: [of(1, { id: 6 })], next: 1 });
  });

  it("hasn't said whether an agent has a role where its keys are", async () => {
    const uses = {
      accounts: [],
      moreAccounts: false,
      through: null,
      repos: [{ repoId: 1 }, { repoId: 2, hasRole: false }],
      next: null,
    };
    expect(
      (
        await TenantClient.agentKeyUses(tenant(uses), { tenantId: 1 }, 2)
      ).repos.map((r) => r.hasRole),
    ).toEqual([null, false]);
  });

  it("hasn't said how many agents spent, when each last did, or who is now", async () => {
    const answer = {
      team: { microUsd: 3, days: [1, 2] },
      since: 1,
      agents: [{ accountId: 2, microUsd: 3, days: [1, 2], below: 0, on: [] }],
      goals: [],
    };
    const read = await TenantClient.spent(
      tenant(answer),
      { tenantId: 1 },
      [0, 1, 2],
    );
    expect(read).toEqual({
      ...answer,
      agents: answer.agents.map((a) => ({ ...a, lastAt: null, now: false })),
      agentsCount: null,
      spendingNow: null,
    });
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

  it("doesn't say whether Claude Code stands still for a step (githost#841)", async () => {
    const mentions = [{ ...said, wrote }];
    const step = { wants: "run a command", what: "make", waits: true };
    const asks = [
      { step, mentions },
      { step: null, mentions },
    ];
    expect(
      await InboxClient.ready(inbox({ groups: [{ asks }], more: false }), ref),
    ).toEqual({
      groups: [
        { asks: [{ step: { ...step, held: false }, mentions }, asks[1]] },
      ],
      more: false,
    });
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
              step: {
                wants: "run a command",
                what: "make",
                waits: true,
                held: true,
              },
              mentions,
            },
          ],
        },
      ],
      more: true,
      mentioned: [3],
      news: [{ repoId: 3, ask: { mentions } }],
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

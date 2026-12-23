// What a client answers when the object it asked is still on the version before this one, as some are for a few
// minutes after a deploy: Home's read without the month's days, what needs a person without where it asked, and a
// person's Inbox without which comment asked them. Deploy 58 sends none of these.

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

const home = (answer: unknown) =>
  TenantClient.home(tenant(answer), { tenantId: 1 }, [0], [0], 0);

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
  it("has no month's days", async () => {
    const answer = {
      spend: {},
      done: { closed: [], more: false },
      toTry: { offers: [], more: false },
      machines: { period: "2031-03", usedMicros: 5 },
    };
    expect(await home(answer)).toEqual({ ...answer, month: [] });
  });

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

  it("keeps what this version sends", async () => {
    const answer = {
      spend: {},
      done: {},
      toTry: { offers: [], more: true },
      month: [7],
      machines: { period: "2026-12", usedMicros: 5 },
    };
    expect(await home(answer)).toEqual(answer);
  });
});

/** A Tenant's word of what needs a person, and what it says since: where each asked, and the computer. */
const needs = (agent: object, group: object) => ({
  standings: [
    {
      sourceId: 1,
      agents: [{ agentId: 5, ...agent }],
      groups: [{ need: "asks", ...group }],
      more: false,
    },
  ],
});

describe("what needs a person, from a Tenant on the version before", () => {
  const read = (answer: unknown) =>
    TenantClient.viewNeeds(
      { TenantDomain: answering(answer), token: undefined },
      { tenantId: 1 },
    );

  it("doesn't say where an agent asked, nor which computer", async () => {
    expect(await read(needs({}, {}))).toEqual(
      needs(
        { working: null, startedBy: null, on: null, message: null },
        { runner: null },
      ),
    );
  });

  it("keeps what this version sends", async () => {
    const answer = needs(
      {
        working: false,
        startedBy: 6,
        on: { repoId: 7, thing: "issue/8" },
        message: "m",
      },
      { runner: { id: "r", of: 1 } },
    );
    expect(await read(answer)).toEqual(answer);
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

  it("doesn't say which comment asked, whether a question is over, a message's words, or an agent's step", async () => {
    expect(
      await InboxClient.asked(
        inbox({ asked: [{ mentions: [said] }] }),
        ref,
        [],
        ["m"],
      ),
    ).toEqual({
      asked: [{ over: null, mentions: [{ ...said, wrote: null }] }],
      messages: [],
    });
    expect(
      await InboxClient.ready(
        inbox({ groups: [{ asks: [{ mentions: [said] }] }], more: false }),
        ref,
      ),
    ).toEqual({
      groups: [
        { asks: [{ step: null, mentions: [{ ...said, wrote: null }] }] },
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

describe("what an agent waits on, from a Tenant on the version before", () => {
  const read = (answer: unknown) =>
    TenantClient.waiting(
      { TenantDomain: answering(answer), token: undefined },
      { tenantId: 1 },
    );
  const before = { waiting: [], lapsed: null, elsewhere: [] };

  it("has no open questions to remind it of", async () => {
    expect(await read(before)).toEqual({ ...before, questions: [] });
  });

  it("keeps what this version sends", async () => {
    const answer = {
      ...before,
      questions: [{ account: 1, repoId: null, thing: null, at: 5 }],
    };
    expect(await read(answer)).toEqual(answer);
  });
});

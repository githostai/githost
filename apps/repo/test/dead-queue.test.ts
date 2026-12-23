// repo's githost-dead consumer: what each kind of dead message is logged as, and that nothing private
// a message carries reaches the log.
import type { Message, MessageBatch } from "@cloudflare/workers-types";
import * as Inbound from "@githost/lib/inbound";
import { afterEach, describe, expect, it, vi } from "vitest";
import { resources } from "../resources.ts";
import * as Dead from "../src/dead/dead-queue.ts";
import * as LostStarts from "../src/dead/lost-starts.ts";
import type * as Webhooks from "../src/webhooks/webhooks.ts";

const wake: Inbound.WakeMessage = {
  kind: "wake",
  agentId: 41,
  authors: [7],
  reasons: ["mention"],
  at: 1,
};
const took: Inbound.TookMessage = { kind: "took", agentId: 41, at: 1 };
const moved: Inbound.SessionMovedMessage = {
  kind: "session/moved",
  agentId: 41,
  session: "PRIVATE session",
  runner: "PRIVATE laptop",
  seq: 3,
  state: "asleep",
  why: "PRIVATE reason",
  nativeId: "PRIVATE id",
  workdir: "/Users/PRIVATE/work", // paths-ok: a fixture
  kept: [
    {
      repo: "PRIVATE/repo",
      ref: "refs/heads/PRIVATE",
      sha: null,
      result: null,
      notes: ["PRIVATE note"],
    },
  ],
  until: null,
  remoteControlUrl: "https://claude.ai/PRIVATE",
  remoteControlLink: null,
  asking: null,
  ran: null,
};
const left: Inbound.MemberLeftMessage = {
  kind: "member-left",
  orgId: 9,
  memberId: 7,
  at: 1,
};
const demoted: Inbound.OwnerDemotedMessage = {
  kind: "owner-demoted",
  orgId: 9,
  memberId: 7,
  at: 1,
};
const usage: Inbound.UsageNoticeMessage = {
  kind: "usage-notice",
  tenantId: 9,
  metric: "ci",
  period: "2026-12",
  level: 80,
  used: 1600,
  included: 2000,
  plan: "PRIVATE plan",
  at: 1,
};
const leaked: Inbound.CredentialLeakedMessage = {
  kind: "credential-leaked",
  accountId: 9,
  hashes: ["a".repeat(64)],
  where: "in a push to PRIVATE/repo",
};
const by = { id: 7, kind: "user", login: "mona" } as const;
const assigned: Inbound.AssignStartMessage = {
  kind: "assign-start",
  key: "a12.88",
  agentId: 41,
  repo: { repoId: 12, tenantId: 9, name: "PRIVATE/repo" },
  issue: 5,
  pull: false,
  by,
  byOwner: null,
  at: 1,
};
const wrote: Inbound.MessageStartMessage = {
  kind: "message-start",
  key: "mPRIVATE",
  agentId: 41,
  message: "PRIVATE",
  by,
  byOwner: null,
  at: 1,
};
const delivery: Webhooks.DeliveryMessage = {
  repoId: 12,
  webhookId: 3,
  event: "push",
  action: null,
  eventSeq: 88,
  guid: "5f0c1a2e-0000-4000-8000-000000000001",
  redeliver: null,
};

const KNOWN: readonly (readonly [unknown, string])[] = [
  [wake, "a wake: agent 41"],
  [took, "a wake's answer: agent 41"],
  [{ ...took, kind: "gone" }, "word that nothing listens: agent 41"],
  [moved, "a session's move to asleep: agent 41"],
  [left, "a member's leaving: organization 9, member 7"],
  [demoted, "an owner made a member: organization 9, member 7"],
  [assigned, "a start (assign-start): agent 41"],
  [wrote, "a start (message-start): agent 41"],
  [usage, "a usage notice: account 9, ci 80%"],
  [
    leaked,
    `githost credentials NOT ENDED: account 9, hashes ${"a".repeat(64)}`,
  ],
  [
    delivery,
    "a webhook delivery: repository 12, webhook 3, push, delivery 5f0c1a2e-0000-4000-8000-000000000001",
  ],
  [
    { repo: "r12", job_id: "j-1", error: "PRIVATE: no such path" },
    "a pack job's report: repository 12, job j-1",
  ],
];

const message = (
  body: unknown,
  id: string,
): Message<unknown> & { acked: boolean; again: number | undefined } => ({
  id,
  timestamp: new Date("2026-12-15T10:00:00Z"),
  body,
  attempts: 1,
  acked: false,
  again: undefined,
  ack() {
    this.acked = true;
  },
  retry(options) {
    this.again = options?.delaySeconds;
  },
});

const never: Dead.PutBack = () => {
  throw new Error("nothing here goes back on a queue");
};

/** Every start's asker told. */
const nobody: LostStarts.Tell = (starts) =>
  Promise.resolve(starts.map(() => true));

describe("githost-dead", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("says what each message was and whose", () => {
    for (const [body, says] of KNOWN) expect(Dead.describe(body)).toBe(says);
  });

  it("logs a line for each message in a batch, with nothing private in it", async () => {
    const lines: string[] = [];
    vi.spyOn(console, "error").mockImplementation((line: unknown) => {
      lines.push(String(line));
    });
    const bodies: unknown[] = [
      ...KNOWN.map(([body]) => body),
      // Shapes no consumer sends: a field that isn't what it should be, and things that aren't messages.
      { kind: "wake", agentId: "PRIVATE" },
      { kind: "session/moved", agentId: 41, state: "PRIVATE state" },
      { repo: "PRIVATE/repo", job_id: "j-1" },
      { PRIVATE: "PRIVATE" },
      "PRIVATE",
      null,
    ];
    const batch: Pick<MessageBatch<unknown>, "messages"> = {
      messages: bodies.map((b, i) => message(b, "m" + String(i))),
    };
    const told: number[][] = [];
    await Dead.processBatch(
      batch as MessageBatch<unknown>,
      (ids) => {
        told.push([...ids]);
        return Promise.resolve();
      },
      () => Promise.resolve(),
      nobody,
    );
    // The one well-formed wake's agent is told its wake was lost, once (githost#668).
    expect(told).toEqual([[41]]);
    expect(lines).toHaveLength(bodies.length);
    expect(lines.join("\n")).not.toContain("PRIVATE");
    expect(lines[0]).toBe(
      "githost-dead: a wake: agent 41 (message m0, sent 2026-12-15T10:00:00.000Z)",
    );
    expect(lines.at(-1)).toContain("a message of no known shape (message m17");
  });

  it("tells each agent once however many of its wakes a batch holds, and nobody when none is a wake", async () => {
    const told: number[][] = [];
    const lost: Dead.LostWakes = (ids) => {
      told.push([...ids]);
      return Promise.resolve();
    };
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    const batchOf = (bodies: unknown[]) =>
      ({
        messages: bodies.map((b, i) => message(b, "m" + String(i))),
      }) as Pick<MessageBatch<unknown>, "messages"> as MessageBatch<unknown>;
    await Dead.processBatch(
      batchOf([wake, { ...wake, agentId: 42 }, wake, took]),
      lost,
      never,
      nobody,
    );
    await Dead.processBatch(batchOf([took, moved]), lost, never, nobody);
    expect(told).toEqual([[41, 42]]);
  });

  it("puts what ends somebody's access back on its queue, marked, and then acks it", async () => {
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    // The last is one this code can't read, from a newer Worker: its kind is enough.
    const newer = { kind: "member-left", organization: "9" };
    const look: Inbound.CodespaceLookMessage = {
      kind: "codespace-look",
      accountId: 9,
      codespaceId: "c-1",
    };
    const messages = [leaked, left, demoted, look, newer].map((b, i) =>
      message(b, "m" + String(i)),
    );
    const others = [wake, moved, usage, delivery, "text", null].map((b, i) =>
      message(b, "o" + String(i)),
    );
    const sent: unknown[] = [];
    await Dead.processBatch(
      { messages: [...messages, ...others] } as Pick<
        MessageBatch<unknown>,
        "messages"
      > as MessageBatch<unknown>,
      () => Promise.resolve(),
      (queue, body) => {
        // Not acked before it's there.
        expect(messages[sent.length]?.acked).toBe(false);
        sent.push([queue, body]);
        return Promise.resolve();
      },
      nobody,
    );
    expect(sent).toEqual([
      ["githost-credential-leaked", { ...leaked, again: true }],
      ["githost-member-left", { ...left, again: true }],
      ["githost-member-left", { ...demoted, again: true }],
      ["githost-member-left", { ...look, again: true }],
      ["githost-member-left", { ...newer, again: true }],
    ]);
    expect(messages.every((m) => m.acked)).toBe(true);
    // auth reads them as it did the first time.
    expect(Inbound.isCredentialLeakedMessage({ ...leaked, again: true })).toBe(
      true,
    );
    for (const m of [left, demoted, look])
      expect(Inbound.isMemberLeftMessage({ ...m, again: true })).toBe(true);
  });

  it("keeps one that couldn't be put back, for about three days, and goes on with the rest", async () => {
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    const [first, second] = [message(leaked, "m0"), message(left, "m1")];
    await Dead.processBatch(
      { messages: [first, second] } as Pick<
        MessageBatch<unknown>,
        "messages"
      > as MessageBatch<unknown>,
      () => Promise.resolve(),
      (queue) =>
        queue === "githost-credential-leaked"
          ? Promise.reject(new Error("no"))
          : Promise.resolve(),
      nobody,
    );
    expect(first).toMatchObject({ acked: false, again: 10 });
    expect(second).toMatchObject({ acked: true, again: undefined });
    const retries = resources("production").queues.consumers.find(
      (c) => c.queue === "githost-dead",
    )?.maxRetries;
    let s = 0;
    for (let n = 1; n <= (retries ?? 0); n++) s += Dead.backDelay(n);
    expect(s).toBeGreaterThan(2.5 * 86_400);
    expect(s).toBeLessThan(3.5 * 86_400);
  });

  it("tells whoever asked for a start that never came, and keeps the message until they are", async () => {
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    const messages = [assigned, wake, wrote].map((b, i) =>
      message(b, "m" + String(i)),
    );
    const asked: unknown[] = [];
    await Dead.processBatch(
      { messages } as Pick<
        MessageBatch<unknown>,
        "messages"
      > as MessageBatch<unknown>,
      () => Promise.resolve(),
      never,
      (starts) => {
        asked.push(...starts);
        return Promise.resolve([true, false]);
      },
    );
    expect(asked).toEqual([assigned, wrote]);
    expect(messages[0]).toMatchObject({ acked: true, again: undefined });
    expect(messages[2]).toMatchObject({ acked: false, again: 10 });
  });

  it("says what wasn't started and what to do, and nothing of the agent to someone who only wrote to it", () => {
    expect(LostStarts.lineOf(assigned, "acme/scout")).toEqual({
      title:
        "acme/scout wasn't started on PRIVATE/repo#5: githost tried for over two hours. To try again, unassign acme/scout from the issue and assign acme/scout again",
      url: "/PRIVATE/repo/issues/5",
    });
    expect(
      LostStarts.lineOf({ ...assigned, pull: true }, "acme/scout"),
    ).toMatchObject({ url: "/PRIVATE/repo/pull/5" });
    expect(LostStarts.lineOf(wrote, "acme/scout")).toEqual({
      title:
        "acme/scout has your message, but githost couldn't work out whether to start acme/scout for it. If acme/scout isn't running, whoever may start it can do that on this page",
      url: "/agents/acme/scout",
    });
  });
});

// githost credentials in a transcript append (src/transcript/transcript-leaks.ts): redacted before
// they're stored; those of anyone outside the agent's chain ended at once; the agent's own and its
// person's left working. And only the conversation is stored (@githost/lib/conversation).
import { reads } from "@githost/directory/d1";
import {
  env,
  runDurableObjectAlarm,
  runInDurableObject,
} from "cloudflare:test";
import { credentialHash } from "@githost/lib/claims-cache";
import * as Queue from "@githost/lib/queue";
import * as QueueSql from "@githost/lib/queue-sql";
import { describe, expect, it } from "vitest";
import * as Account from "../../src/account/account.ts";
import { AccountDomain } from "../../src/account/account-domain.ts";
import * as Credential from "../../src/credential/credential.ts";
import * as RunnerSql from "../../src/runner/runner-sql.ts";
import * as SessionSql from "../../src/session/session-sql.ts";
import { whereFor } from "../../src/transcript/transcript-leaks.ts";
import { SESSION_FIXTURES } from "../fixtures/session.ts";
import {
  ACCOUNTS,
  type Account as FixtureAccount,
} from "../fixtures/fixture.ts";
import {
  makeWorld,
  rawToken,
  runnerSeal,
  storeRunner,
  stubOf,
} from "./replay.ts";

const AGENT = ACCOUNTS.agent;

async function world(): Promise<void> {
  await makeWorld(SESSION_FIXTURES.start);
  await storeRunner("person", false);
  await runInDurableObject(
    env.AccountDomain.getByName(Account.objectName({ accountId: AGENT })),
    (instance) => {
      if (!(instance instanceof AccountDomain))
        throw new Error("not an Account");
      const context = instance.initContext(
        reads(env.directory),
        reads(env.signin),
      );
      if (context === undefined) throw new Error("not constructed");
      const ref = { accountId: AGENT, id: "s1" };
      const at = Date.now();
      SessionSql.insert(
        context.sql,
        {
          ...ref,
          runner: "r1",
          runnerOwnerId: ACCOUNTS.person,
          startedBy: ACCOUNTS.person,
          goal: null,
          message: null,
          renews: null,
          resumes: null,
          metered: false,
          place: "computer",
        },
        at,
      );
      SessionSql.move(context.sql, ref, "running", at, {});
    },
  );
  const listed = await env.transcripts.list({
    prefix: "transcripts/" + String(AGENT) + "/",
  });
  if (listed.objects.length > 0)
    await env.transcripts.delete(listed.objects.map((o) => o.key));
}

async function append(start: number, text: string): Promise<void> {
  const r = await stubOf("agent").fetch(
    "https://auth/transcripts/s1?start=" + String(start),
    {
      method: "POST",
      headers: {
        Authorization: "Bearer " + (await runnerSeal("r1", "person")),
      },
      body: text,
    },
  );
  expect(r.status, await r.clone().text()).toBe(200);
  await r.body?.cancel();
}

/** Every byte stored for s1, in order. */
async function stored(): Promise<string> {
  const listed = await env.transcripts.list({
    prefix: "transcripts/" + String(AGENT) + "/",
  });
  const parts = await Promise.all(
    listed.objects.map(async (o) => ({
      key: o.key,
      text: (await (await env.transcripts.get(o.key))?.text()) ?? "",
    })),
  );
  // Keys hold each part's start, zero-padded: in key order is in offset order.
  return parts
    .sort((a, b) => a.key.localeCompare(b.key))
    .map((p) => p.text)
    .join("");
}

async function verifies(as: FixtureAccount, token: string): Promise<number> {
  const r = await stubOf(as).fetch("https://auth/verify", {
    method: "POST",
    headers: {
      Authorization: "Bearer " + token,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({ aud: ["repo"], rid: "test", meter: null }),
  });
  await r.body?.cancel();
  return r.status;
}

/** A line of the conversation. */
const said = (text: string): string =>
  JSON.stringify({
    type: "assistant",
    message: { content: [{ type: "text", text }] },
  }) + "\n";

const secretOf = (token: string): string => token.slice(4, 47);

describe("a transcript append holding githost credentials", () => {
  it("stores them redacted, ends a stranger's, and leaves the agent's person's working", async () => {
    await world();
    const stranger = await rawToken("admin", "personal", "admin");
    const person = await rawToken("person", "personal", "person");
    const line = said(`ADMIN=${stranger} OWNER=${person}`);
    await append(0, line);
    const text = await stored();
    expect(text.length).toBe(line.length);
    expect(text).not.toContain(secretOf(stranger));
    expect(text).not.toContain(secretOf(person));
    expect(text).toContain("*".repeat(43));
    expect(await verifies("admin", stranger)).toBe(401);
    expect(await verifies("person", person)).toBe(200);
  });

  it("stars out another service's key", async () => {
    await world();
    // Made up, and put together here, so no scanner takes this file for a leak.
    const key = `sk_live_${"aB3dE5fG7hJ9kLmNpQrStUvW"}`;
    const claude = `sk-ant-api03-${"aB3dE5fG7hJ9kLmNpQrStUvWxYz01_-".repeat(3)}AA`;
    await append(0, said(`STRIPE=${key}`) + said(`${claude} done`));
    const text = await stored();
    expect(text).toContain(`STRIPE=sk_live_${"*".repeat(24)}"`);
    expect(text).toMatch(/sk-ant-api03-\*+ done"/);
    expect(text).not.toContain("aB3dE5fG7hJ9");
  });

  it("hides a computer's key and tells the agent's person, whose key it is, leaving it working", async () => {
    await world();
    // Another of the person's computers: `world` made r1, whose key its runner holds.
    const key = Credential.mint("n", ACCOUNTS.person);
    const hash = await credentialHash(key);
    await runInDurableObject(stubOf("person"), (_instance, state) => {
      RunnerSql.insert(state.storage.sql, {
        accountId: ACCOUNTS.person,
        id: "r2",
        name: "desk",
        kind: "local",
        capacity: 4,
        hash,
        agentId: null,
        createdBy: ACCOUNTS.person,
      });
    });
    await append(0, said(`KEY=${key}`));
    expect(await stored()).not.toContain(secretOf(key));
    const computer = await runInDurableObject(
      stubOf("person"),
      (_instance, state) => ({
        revokedAt: RunnerSql.selectByHash(state.storage.sql, hash)?.revokedAt,
        keyFound: RunnerSql.selectKeyFound(state.storage.sql, {
          accountId: ACCOUNTS.person,
          id: "r2",
        }),
      }),
    );
    expect(computer.revokedAt).toBeNull();
    expect(computer.keyFound?.where).toMatch(/^in a conversation of .+'s?$/);
    expect(computer.keyFound?.kept).toBe(false);
  });

  it("keeps nothing of a line cut across appends, so no part of a token in it, and goes on at the next line", async () => {
    await world();
    const own = await rawToken("agent", "personal", "agent");
    const cut = said(`T=${own}`);
    const at = cut.indexOf(own) + 30;
    const pieces = [
      said("before") + cut.slice(0, at),
      // One wholly inside the line, too.
      cut.slice(at, at + 5),
      cut.slice(at + 5) + said("after"),
    ];
    let start = 0;
    for (const piece of pieces) {
      await append(start, piece);
      start += piece.length;
    }
    expect(await stored()).toBe(
      said("before") + " ".repeat(cut.length - 1) + "\n" + said("after"),
    );
    // None of it is stored, so it goes on working.
    expect(await verifies("agent", own)).toBe(200);
  });

  it("stores the conversation and nothing else of the harness's file, every line where it was", async () => {
    await world();
    const kept = said("hello");
    const other =
      JSON.stringify({ type: "a-later-type", text: "NOT KEPT" }) + "\n";
    const more =
      JSON.stringify({
        type: "assistant",
        requestId: "NOT KEPT",
        message: { content: [{ type: "text", text: "ask ada@example.com" }] },
      }) + "\n";
    await append(0, kept + other + more + "NOT KEPT, not JSON\n" + kept);
    const lines = (await stored()).split("\n");
    expect(lines.map((l) => l.length + 1).slice(0, -1)).toEqual([
      kept.length,
      other.length,
      more.length,
      19,
      kept.length,
    ]);
    expect(lines.map((l) => l.trimEnd())).toEqual([
      kept.trimEnd(),
      "",
      said("ask " + "*".repeat(15)).trimEnd(),
      "",
      kept.trimEnd(),
      "",
    ]);
  });

  it("leaves the agent's own token working when it's whole in one append", async () => {
    await world();
    const own = await rawToken("agent", "personal", "agent");
    await append(0, said(`T=${own}`));
    expect(await stored()).not.toContain(secretOf(own));
    expect(await verifies("agent", own)).toBe(200);
  });

  it("ends a stranger's credential from the queue, past an append's own calls", async () => {
    await world();
    const stranger = await rawToken("admin", "personal", "admin");
    const hash = await credentialHash(stranger);
    // What an append queues once it has made MAX_REVOKE_NOW calls, or when the account didn't answer.
    await inAgent(async (c) => {
      QueueSql.enqueue(
        c.sql,
        {
          type: "transcript/leaked",
          accountId: ACCOUNTS.admin,
          hashes: [hash],
          where: "in an agent's session transcript on githost",
        },
        { priority: Queue.PRIORITY_BACKGROUND },
      );
      // A request arms the alarm on its way out; this write isn't one.
      await c.storage.setAlarm(Date.now());
    });
    expect(await verifies("admin", stranger)).toBe(200);
    await runDurableObjectAlarm(stubOf("agent"));
    expect(await verifies("admin", stranger)).toBe(401);
  });

  it("settles a queued credential naming an account this instance never made, without retrying", async () => {
    await world();
    await inAgent(async (c) => {
      QueueSql.enqueue(
        c.sql,
        {
          type: "transcript/leaked",
          // The right shape, from somewhere else: no Account here is this one.
          accountId: 987_654_321,
          hashes: ["0".repeat(64)],
          where: "in an agent's session transcript on githost",
        },
        { priority: Queue.PRIORITY_BACKGROUND },
      );
      await c.storage.setAlarm(Date.now());
    });
    await runDurableObjectAlarm(stubOf("agent"));
    const left = await inAgent(
      (c) =>
        c.sql
          .exec<{ n: number }>(
            "SELECT count(*) AS n FROM actor_queue WHERE type = 'transcript/leaked'",
          )
          .one().n,
    );
    expect(left).toBe(0);
  });

  it("names the session only to the agent's own people", () => {
    const chain = new Set<number>([AGENT, ACCOUNTS.person]);
    expect(whereFor(chain, ACCOUNTS.person, "s-1")).toContain("s-1");
    const told = whereFor(chain, ACCOUNTS.admin, "s-1");
    expect(told).not.toContain("s-1");
    expect(told).not.toContain("your agent");
  });
});

/** Run `f` in the agent's object, with its Context. */
async function inAgent<T>(
  f: (context: NonNullable<ReturnType<AccountDomain["initContext"]>>) => T,
): Promise<T> {
  return await runInDurableObject(
    env.AccountDomain.getByName(Account.objectName({ accountId: AGENT })),
    (instance) => {
      if (!(instance instanceof AccountDomain))
        throw new Error("not an Account");
      const context = instance.initContext(
        reads(env.directory),
        reads(env.signin),
      );
      if (context === undefined) throw new Error("not constructed");
      return f(context);
    },
  );
}

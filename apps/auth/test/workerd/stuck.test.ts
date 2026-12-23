// Whoever runs the instance hears of a step that must not be lost and is stuck (githost/githost#854). A
// member left an organization, and one of its agents doesn't answer the walk that ends the tokens they made
// there: the walk catches that and queues its own next try, which its queue alone would never call stuck.
// Half an hour on, the directory says so, with no name and no error's words, and once the agent answers, no longer.
import { query, reads } from "@githost/directory/d1";
import { stuckQuery } from "@githost/directory/stuck";
import * as Queue from "@githost/lib/queue";
import * as QueueSql from "@githost/lib/queue-sql";
import {
  env,
  runDurableObjectAlarm,
  runInDurableObject,
} from "cloudflare:test";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { AccountDomain } from "../../src/account/account-domain.ts";
import { SESSION_FIXTURES } from "../fixtures/session.ts";
import { ACCOUNTS } from "../fixtures/fixture.ts";
import {
  construct,
  makeWorld,
  principalSeal,
  serviceSeal,
  setMembers,
  stubOf,
} from "./replay.ts";

const MINUTE = 60_000;

const post = async (
  id: number,
  seal: string,
  path: string,
  body: unknown,
): Promise<{ status: number; text: string }> => {
  const answer = await env.AccountDomain.getByName("a" + String(id)).fetch(
    "https://auth" + path,
    {
      method: "POST",
      headers: {
        Authorization: "Bearer " + seal,
        "Content-Type": "application/json",
      },
      body: JSON.stringify(body),
    },
  );
  return { status: answer.status, text: await answer.text() };
};

/** The organization's next step, as if `minutes` had passed since the last. */
async function stepAfter(minutes: number): Promise<void> {
  await runInDurableObject(stubOf("org"), async (_instance, state) => {
    state.storage.sql.exec(
      "UPDATE actor_queue SET scheduled = scheduled - ?1, failing = failing - ?1",
      minutes * MINUTE,
    );
    await state.storage.setAlarm(Date.now());
  });
  await runDurableObjectAlarm(stubOf("org"));
}

const stuck = () => query(reads(env.directory), stuckQuery(Date.now()));

beforeEach(() => {
  vi.spyOn(console, "error").mockImplementation(() => {});
});
afterEach(() => {
  vi.restoreAllMocks();
});

describe("a member's leaving that can't end the tokens they made", () => {
  it("is said to be stuck after half an hour, and no longer once it's through", async () => {
    await makeWorld(SESSION_FIXTURES.start);
    for (const other of ["org", "stranger"] as const)
      expect((await construct(other)).status).toBe(201);
    await setMembers("org", ["person", "stranger"], []);
    const made = await post(
      ACCOUNTS.org,
      await principalSeal("person", "session"),
      "/agents",
      { name: "keeper", displayName: null, budget: null, given: null },
    );
    expect(made.status, made.text).toBe(201);
    const { agent } = JSON.parse(made.text) as {
      agent: { accountId: number };
    };
    const its = env.AccountDomain.getByName("a" + String(agent.accountId));
    // It answers nothing, as in a deploy that went wrong.
    let answers = false;
    await runInDurableObject(its, (instance) => {
      if (!(instance instanceof AccountDomain)) throw new Error("no Account");
      const fetch = instance.fetch.bind(instance);
      instance.fetch = (request) =>
        answers
          ? fetch(request)
          : Promise.resolve(new Response("no", { status: 503 }));
    });

    await setMembers("org", ["stranger"], []);
    const heard = await post(
      ACCOUNTS.org,
      await serviceSeal("auth", "member-left", { for: ACCOUNTS.person }),
      "/agents/member-left",
      { memberId: ACCOUNTS.person, at: Date.now() },
    );
    expect(heard.status, heard.text).toBe(204);
    await stepAfter(0);
    await stepAfter(10);
    expect(await stuck()).toEqual([]);

    await stepAfter(21);
    const [one, ...more] = await stuck();
    expect(more).toEqual([]);
    if (one === undefined) throw new Error("nothing is said to be stuck");
    const { since, ...what } = one;
    expect(what).toEqual({
      step: "agents/member-left",
      means: "access",
      kind: "account",
      number: ACCOUNTS.org,
    });
    expect(Date.now() - since).toBeGreaterThanOrEqual(31 * MINUTE);

    answers = true;
    await stepAfter(1);
    expect(await stuck()).toEqual([]);
  });
});

describe("a step that catches its own failure", () => {
  /** What an agent's queue holds of `type`: since when it has been failing, and what it tries again. */
  const waiting = async (type: string) =>
    await runInDurableObject(stubOf("agent"), (_instance, state) =>
      state.storage.sql
        .exec<{ failing: number | null }>(
          "SELECT failing FROM actor_queue WHERE type = ?",
          type,
        )
        .toArray(),
    );

  const at = Date.UTC(2027, 0, 1);
  const to = ACCOUNTS.stranger;

  const messages = [
    { type: "goal/message", id: "m1", to, from: ACCOUNTS.agent, at, text: "x" },
    { type: "tree/notice", to, event: "e1", title: "x", at },
    {
      type: "budget/land",
      to,
      entry: {
        id: "x1",
        kind: "transfer",
        at,
        lastAt: null,
        microUsd: 1,
        agentId: to,
        otherId: ACCOUNTS.agent,
        byId: null,
        session: null,
        goal: null,
        rule: null,
        model: null,
        tokens: { uncached: 0, cached: 0, output: 0 },
      },
    },
  ] as const;

  it.each(messages)("says so with its next try: $type", async (message) => {
    await makeWorld(SESSION_FIXTURES.start);
    const no = () => Promise.resolve(new Response("no", { status: 503 }));
    for (const its of [
      env.AccountDomain.getByName("a" + String(to)),
      env.InboxDomain.getByName("i" + String(to)),
    ])
      await runInDurableObject(its, (instance) => {
        instance.fetch = no;
      });
    await runInDurableObject(stubOf("agent"), async (_instance, state) => {
      state.storage.sql.exec("DELETE FROM actor_queue");
      QueueSql.enqueue(state.storage.sql, message, {
        priority: Queue.PRIORITY_FOREGROUND,
      });
      await state.storage.setAlarm(Date.now());
    });
    await runDurableObjectAlarm(stubOf("agent"));
    expect(await waiting(message.type)).toEqual([
      { failing: expect.any(Number) as number },
    ]);
  });
});

// How many agents an owner has, against its limit (githost#967): those neither retired nor revoked. The count moves with each
// agent's row, whatever ends the agent or brings it back, and an owner counted wrong before counts its own.
import { env } from "cloudflare:workers";
import { runDurableObjectAlarm, runInDurableObject } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import * as Account from "../../src/account/account.ts";
import { AccountDomain } from "../../src/account/account-domain.ts";
import * as AgentsSql from "../../src/agents/agents-sql.ts";
import { AGENTS_FIXTURES } from "../fixtures/agents.ts";
import { ACCOUNTS } from "../fixtures/fixture.ts";
import { makeWorld, principalSeal, stubOf } from "./replay.ts";

const agentStub = (id: number) =>
  env.AccountDomain.getByName(Account.objectName({ accountId: id }));

async function call(
  stub: ReturnType<typeof agentStub>,
  method: string,
  path: string,
  body: unknown = null,
): Promise<{ status: number; body: unknown }> {
  const response = await stub.fetch("https://auth" + path, {
    method,
    headers: {
      Authorization: "Bearer " + (await principalSeal("person", "session")),
      ...(body === null ? {} : { "Content-Type": "application/json" }),
    },
    ...(body === null ? {} : { body: JSON.stringify(body) }),
  });
  const text = await response.text();
  return {
    status: response.status,
    body: text === "" ? null : JSON.parse(text),
  };
}

const make = (name: string) =>
  call(stubOf("person"), "POST", "/agents", {
    name,
    displayName: null,
    budget: null,
    given: null,
  });

async function made(name: string): Promise<number> {
  const answer = await make(name);
  expect(answer.status).toBe(201);
  const { agent } = answer.body as { agent: { accountId: number } };
  return agent.accountId;
}

/** `what` done to the agent, and heard by its owner's list. */
async function done(
  id: number,
  what: "retire" | "revoke" | "restore",
): Promise<void> {
  const body = what === "retire" ? { reason: null } : null;
  expect((await call(agentStub(id), "POST", "/" + what, body)).status).toBe(
    what === "retire" ? 202 : 200,
  );
  for (let i = 0; i < 8; i++)
    if (!(await runDurableObjectAlarm(agentStub(id)))) break;
}

/** What the owner keeps, which is what its rows say: the agents its list has, and those of them that can work. */
const counts = () =>
  runInDurableObject(stubOf("person"), (_instance, { storage }) => {
    const kept = {
      listed: AgentsSql.selectLiveCount(storage.sql),
      working: AgentsSql.selectWorkingCount(storage.sql),
    };
    expect(
      storage.sql
        .exec(
          "SELECT count(*) AS listed, count(*) - count(revokedAt) AS working FROM OwnedAgent WHERE made = 1 AND retiredAt IS NULL",
        )
        .one(),
    ).toEqual(kept);
    return kept;
  });

const limit = (most: number) =>
  runInDurableObject(stubOf("person"), (_instance, { storage }) => {
    storage.sql.exec(
      "INSERT OR REPLACE INTO Cap (accountId, name, cap) VALUES (?, 'agents', ?)",
      ACCOUNTS.person,
      most,
    );
  });

describe("an owner at its limit of agents", () => {
  it("can make another once one is retired, or revoked", async () => {
    await makeWorld(AGENTS_FIXTURES.create);
    const one = await made("one");
    const two = await made("two");
    await limit((await counts()).working);
    expect(await make("three")).toMatchObject({
      status: 422,
      body: { type: "too_many_agents" },
    });
    await done(one, "retire");
    await made("three");
    expect((await make("four")).status).toBe(422);
    await done(two, "revoke");
    await made("four");
    expect((await make("five")).status).toBe(422);
  });

  it("restores a revoked one only where there's a place for it, and says what to do", async () => {
    await makeWorld(AGENTS_FIXTURES.create);
    const one = await made("one");
    await limit((await counts()).working);
    await done(one, "revoke");
    const two = await made("two");
    const refused = await call(agentStub(one), "POST", "/restore");
    expect(refused).toMatchObject({
      status: 422,
      body: { type: "too_many_agents" },
    });
    expect(JSON.stringify(refused.body)).toContain(
      "retire one first, then restore this one",
    );
    // Refused, it's revoked still, and takes nothing.
    const full = await counts();
    await done(two, "retire");
    await done(one, "restore");
    expect((await counts()).working).toBe(full.working);
  });

  it("restores one its list hasn't heard is revoked, at the last place, which is its own", async () => {
    await makeWorld(AGENTS_FIXTURES.create);
    const one = await made("one");
    const { working } = await counts();
    await limit(working);
    await done(one, "revoke");
    await runInDurableObject(stubOf("person"), (_instance, { storage }) => {
      storage.sql.exec(
        "UPDATE OwnedAgent SET revokedAt = NULL WHERE accountId = ?",
        one,
      );
      storage.sql.exec("UPDATE AgentIds SET revoked = revoked - 1");
    });
    expect((await counts()).working).toBe(working);
    await done(one, "restore");
    expect((await counts()).working).toBe(working);
  });

  it("counts an agent once, however it ends and comes back", async () => {
    await makeWorld(AGENTS_FIXTURES.create);
    const was = await counts();
    const more = (listed: number, working: number) => ({
      listed: was.listed + listed,
      working: was.working + working,
    });
    const one = await made("one");
    const two = await made("two");
    expect(await counts()).toEqual(more(2, 2));
    // Revoked, it's in the list still, and can't work.
    await done(one, "revoke");
    await done(one, "revoke");
    expect(await counts()).toEqual(more(2, 1));
    await done(one, "restore");
    expect(await counts()).toEqual(more(2, 2));
    // Revoked and then retired, it leaves each count once.
    await done(one, "revoke");
    await done(one, "retire");
    expect(await counts()).toEqual(more(1, 1));
    await done(two, "retire");
    expect(await counts()).toEqual(was);
    // The same retirement heard again, later by its clock, takes nothing more.
    await runInDurableObject(stubOf("person"), (_instance, { storage }) => {
      expect(
        AgentsSql.markListed(storage.sql, two, {
          revoked: false,
          retired: true,
          creatorId: ACCOUNTS.person,
          at: Date.now() + 60_000,
        }),
      ).toEqual({ repath: null });
    });
    expect(await counts()).toEqual(was);
    // An agent of an organization that's gone for good: its row goes, and what it counted with it.
    const three = await made("three");
    await done(three, "revoke");
    await runInDurableObject(stubOf("person"), (_instance, { storage }) => {
      AgentsSql.deleteOwned(storage.sql, three);
    });
    expect(await counts()).toEqual(was);
  });

  it("had counted every agent it ever made, and counts those it has once it's on this version", async () => {
    await makeWorld(AGENTS_FIXTURES.create);
    await done(await made("one"), "retire");
    await done(await made("two"), "revoke");
    await made("three");
    // One half made, and the name of an agent from before githost: neither is one it has.
    await runInDurableObject(stubOf("person"), (_instance, { storage }) => {
      for (const [id, placeholder] of [
        [9_000_001, false],
        [9_000_002, true],
      ] as const)
        AgentsSql.insertOwned(storage.sql, {
          accountId: id,
          name: "half-" + String(id),
          displayName: "",
          creatorId: ACCOUNTS.person,
          createdAt: Date.now(),
          placeholder,
        });
      AgentsSql.markPlaceholderMade(storage.sql, 9_000_002, Date.now());
    });
    const right = await counts();
    const ids = () =>
      runInDurableObject(stubOf("person"), (_instance, { storage }) =>
        storage.sql.exec("SELECT next, last FROM AgentIds").one(),
      );
    const next = await ids();
    await runInDurableObject(stubOf("person"), (instance, { storage }) => {
      const { sql } = storage;
      sql.exec("ALTER TABLE AgentIds DROP COLUMN revoked");
      sql.exec("UPDATE AgentIds SET live = 500");
      sql.exec(
        "DELETE FROM _migrations WHERE aspect = 'agents' AND version >= 23",
      );
      sql.exec("DELETE FROM _schema");
      if (instance instanceof AccountDomain) instance.schema.forget();
    });
    await call(stubOf("person"), "GET", "/agents");
    expect(await counts()).toEqual(right);
    // Which id comes next is left as it was.
    expect(await ids()).toEqual(next);
  });
});

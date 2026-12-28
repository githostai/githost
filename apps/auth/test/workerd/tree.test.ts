// The tree aspect in workerd: a revoke ends an agent's credentials at once and its saga marks it in
// its owner's list; a restore brings it back with a new token, that agent only; a person revoked by
// an administrator takes their agents with them through the cascade, and the directory says so; a
// retirement frees the name, moves the children up and hands the repositories to the owner.
import type { SqlStorage } from "@cloudflare/workers-types";
import { NOBODY } from "@githost/lib/audit";
import * as AuditSql from "@githost/lib/audit-sql";
import * as Inbound from "@githost/lib/inbound";
import {
  env,
  runDurableObjectAlarm,
  runInDurableObject,
} from "cloudflare:test";
import { describe, expect, it } from "vitest";
import * as Account from "../../src/account/account.ts";
import type * as Agents from "../../src/agents/agents.ts";
import * as LeftSql from "../../src/left/left-sql.ts";
import * as MachineSql from "../../src/machine/machine-sql.ts";
import * as Machine from "../../src/machine/machine.ts";
import * as RunnerSql from "../../src/runner/runner-sql.ts";
import * as SessionSql from "../../src/session/session-sql.ts";
import * as TreeSql from "../../src/tree/tree-sql.ts";
import { AGENTS_FIXTURES } from "../fixtures/agents.ts";
import {
  ACCOUNTS,
  type Account as FixtureAccount,
} from "../fixtures/fixture.ts";
import { makePast } from "./past-sessions.ts";
import {
  construct,
  makeWorld,
  principalSeal,
  sentTo,
  serviceSeal,
  setMembers,
  setTeams,
  storeRunner,
  stubOf,
} from "./replay.ts";

function field(value: unknown, ...path: string[]): unknown {
  let at: unknown = value;
  for (const key of path)
    at =
      typeof at === "object" && at !== null ? Reflect.get(at, key) : undefined;
  return at;
}

const agentStub = (id: number) =>
  env.AccountDomain.getByName(Account.objectName({ accountId: id }));

/** `method path` at `stub`, as `as` on a session seal. */
async function call(
  stub: ReturnType<typeof agentStub>,
  as: FixtureAccount,
  method: string,
  path: string,
  body: unknown = null,
): Promise<{ status: number; body: unknown }> {
  const response = await stub.fetch("https://auth" + path, {
    method,
    headers: {
      Authorization: "Bearer " + (await principalSeal(as, "session")),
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

/** The person makes an agent: its id and its first token. */
async function makeAgent(name: string): Promise<{ id: number; token: string }> {
  const made = await call(stubOf("person"), "person", "POST", "/agents", {
    name,
    displayName: null,
    budget: null,
    given: null,
  });
  expect(made.status).toBe(201);
  const id = field(made.body, "agent", "accountId");
  const token = field(made.body, "token", "token");
  if (typeof id !== "number" || typeof token !== "string")
    throw new Error("no agent");
  return { id, token };
}

/** Whether `token` verifies at `id`'s Account. */
async function verifies(id: number, token: string): Promise<boolean> {
  const response = await agentStub(id).fetch("https://auth/verify", {
    method: "POST",
    headers: {
      Authorization: "Bearer " + token,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({ aud: ["repo"], rid: "test", meter: null }),
  });
  await response.body?.cancel();
  return response.status === 200;
}

/** What `id`'s Account says to a refused `token`. */
async function refusal(id: number, token: string): Promise<unknown> {
  const response = await agentStub(id).fetch("https://auth/verify", {
    method: "POST",
    headers: {
      Authorization: "Bearer " + token,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({ aud: ["repo"], rid: "test", meter: null }),
  });
  expect(response.status).toBe(401);
  return await response.json();
}

/** `token` with one letter of its secret changed: the same form, and a token nobody holds. */
function nearMiss(token: string): string {
  const i = token.indexOf("_") + 1;
  return (
    token.slice(0, i) + (token[i] === "A" ? "B" : "A") + token.slice(i + 1)
  );
}

/** The owner's list row for `id`: its revoked mark. */
async function listed(id: number): Promise<number | null | undefined> {
  return await runInDurableObject(stubOf("person"), (_instance, state) => {
    const row = state.storage.sql
      .exec<{ revokedAt: number | null }>(
        "SELECT revokedAt FROM OwnedAgent WHERE accountId = ?",
        id,
      )
      .toArray()[0];
    return row?.revokedAt;
  });
}

describe("revoking and restoring an agent", () => {
  it("ends its credentials at once, marks it in its owner's list, and a restore brings it back alone", async () => {
    await makeWorld(AGENTS_FIXTURES.create);
    const { id, token } = await makeAgent("builder");
    expect(await verifies(id, token)).toBe(true);

    const revoked = await call(agentStub(id), "person", "POST", "/revoke");
    expect(revoked.status).toBe(200);
    expect(field(revoked.body, "accountId")).toBe(id);
    const revokedAt = field(revoked.body, "revokedAt");
    expect(typeof revokedAt).toBe("number");
    expect(await verifies(id, token)).toBe(false);
    // Its page says so to its person, and to nobody who doesn't see it among their agents (githost#1012).
    const told = async (who: "person" | "stranger") =>
      (await call(agentStub(id), who, "GET", "/tree")).body;
    expect(field(await told("person"), "revokedAt")).toBe(revokedAt);
    expect(await told("stranger")).not.toHaveProperty("revokedAt");

    // Again changes nothing: the same time.
    const again = await call(agentStub(id), "person", "POST", "/revoke");
    expect(field(again.body, "revokedAt")).toBe(revokedAt);

    // The owner's list hears before the revoke answers, so a read straight after shows it revoked;
    // it still lists it.
    expect(typeof (await listed(id))).toBe("number");
    await runDurableObjectAlarm(agentStub(id));
    expect(typeof (await listed(id))).toBe("number");
    const page = await call(stubOf("person"), "person", "GET", "/agents");
    const agents = field(page.body, "agents");
    const shown: unknown = Array.isArray(agents)
      ? agents.find((a) => field(a, "key", "accountId") === id)
      : undefined;
    expect(field(shown, "key", "revoked")).toBe(true);
    // The directory's row too: the administrators' list says it's revoked.
    const agentRevoked = async (): Promise<number | undefined> =>
      (
        await env.directory
          .prepare("SELECT revoked FROM agents WHERE id = ?")
          .bind(id)
          .first<{ revoked: number }>()
      )?.revoked;
    expect(await agentRevoked()).toBe(1);

    const restored = await call(agentStub(id), "person", "POST", "/restore");
    expect(restored.status).toBe(200);
    expect(field(restored.body, "agent", "login")).toBe("mona/builder");
    const fresh = field(restored.body, "token", "token");
    if (typeof fresh !== "string") throw new Error("no token");
    expect(await verifies(id, fresh)).toBe(true);
    expect(field(await told("person"), "revokedAt")).toBeNull();
    // The old token stays ended.
    expect(await verifies(id, token)).toBe(false);
    await runDurableObjectAlarm(agentStub(id));
    expect(await listed(id)).toBeNull();
    expect(await agentRevoked()).toBe(0);

    // Restoring a live agent is a conflict.
    const twice = await call(agentStub(id), "person", "POST", "/restore");
    expect(twice.status).toBe(409);
  });

  it("shows a restored agent's new token though its home can't be reached, since it's shown only once", async () => {
    await makeWorld(AGENTS_FIXTURES.create);
    const { id } = await makeAgent("builder");
    await call(agentStub(id), "person", "POST", "/revoke");
    const home = env.TenantDomain.getByName("t" + String(ACCOUNTS.person));
    const fails = (on: boolean) =>
      runInDurableObject(home, (_instance, state) => {
        void state.storage.put("deliverFails", on);
      });
    await fails(true);
    const restored = await call(agentStub(id), "person", "POST", "/restore");
    await fails(false);
    expect(restored.status).toBe(200);
    const fresh = field(restored.body, "token", "token");
    if (typeof fresh !== "string") throw new Error("no token");
    expect(await verifies(id, fresh)).toBe(true);
    // Its home hears from the queue.
    for (let i = 0; i < 8; i++)
      if (!(await runDurableObjectAlarm(agentStub(id)))) break;
    const last = (await sentTo(env.TenantDomain, "t" + String(ACCOUNTS.person)))
      .filter((sent) => sent.path === "/replication/deliver")
      .flatMap((sent) => {
        const events: unknown = field(sent.body, "events");
        return Array.isArray(events)
          ? events.map((e: unknown): unknown => e)
          : [];
      })
      .filter(
        (e) =>
          field(e, "type") === "account/standing" &&
          field(e, "accountId") === id,
      )
      .at(-1);
    expect(field(last, "state")).toBe("live");
  });

  it("refuses a stranger, and a restore of a person", async () => {
    await makeWorld(AGENTS_FIXTURES.create);
    const { id } = await makeAgent("builder");
    const stranger = await call(agentStub(id), "agent", "POST", "/revoke");
    expect(stranger.status).toBe(403);
    const person = await call(stubOf("person"), "admin", "POST", "/restore");
    expect(person.status).toBe(422);
  });

  it("is restored by its owner, never by its chain, which would undo the owner's revocation", async () => {
    await makeWorld(AGENTS_FIXTURES.create);
    const { id } = await makeAgent("helper");
    // The helper is the agent's: the agent is its creator, in its chain.
    await runInDurableObject(agentStub(id), (_instance, state) => {
      state.storage.sql
        .exec(
          "UPDATE AgentTree SET creatorId = ?, chain = ? WHERE accountId = ? RETURNING accountId",
          ACCOUNTS.agent,
          JSON.stringify([ACCOUNTS.agent, ACCOUNTS.person]),
          id,
        )
        .toArray();
    });
    expect(
      (await call(agentStub(id), "person", "POST", "/revoke")).status,
    ).toBe(200);
    const byChain = await call(agentStub(id), "agent", "POST", "/restore");
    expect(byChain.status).toBe(403);
    expect(field(byChain.body, "token")).toBeUndefined();
    // Nor by the owner's own fine-grained token: a restore hands back a full one.
    const narrow = await agentStub(id).fetch("https://auth/restore", {
      method: "POST",
      headers: {
        Authorization:
          "Bearer " + (await principalSeal("person", "fine-grained")),
      },
    });
    await narrow.body?.cancel();
    expect(narrow.status).toBe(403);
    expect(
      (await call(agentStub(id), "person", "POST", "/restore")).status,
    ).toBe(200);
  });

  it("tells its home it has ended while revoked, and that it's live again when restored", async () => {
    await makeWorld(AGENTS_FIXTURES.create);
    const { id } = await makeAgent("kept");
    // What the home Tenant was last told of the agent's standing: repo's canStill (an auto-merge's
    // enabler) judges from it, with no seal.
    const told = async (): Promise<unknown[]> =>
      (await sentTo(env.TenantDomain, "t" + String(ACCOUNTS.person)))
        .filter((sent) => sent.path === "/replication/deliver")
        .flatMap((sent) => {
          const events: unknown = field(sent.body, "events");
          return Array.isArray(events)
            ? events.map((e: unknown): unknown => e)
            : [];
        });
    const lastState = async (): Promise<unknown> =>
      (await told())
        .filter(
          (e) =>
            field(e, "type") === "account/standing" &&
            field(e, "accountId") === id,
        )
        .map((e) => field(e, "state"))
        .at(-1);
    expect(await lastState()).toBe("live");
    expect(
      (await call(agentStub(id), "person", "POST", "/revoke")).status,
    ).toBe(200);
    expect(await lastState()).toBe("ended");
    // Its Inbox isn't told whom it answers to as it's revoked, which would hold up revoking the agents below.
    const chains = async (): Promise<number> => {
      for (let i = 0; i < 8; i++)
        if (!(await runDurableObjectAlarm(agentStub(id)))) break;
      return (await sentTo(env.InboxDomain, "i" + String(id))).filter(
        (s) => s.path === "/chain",
      ).length;
    };
    expect(await chains()).toBe(0);
    expect(
      (await call(agentStub(id), "person", "POST", "/restore")).status,
    ).toBe(200);
    expect(await lastState()).toBe("live");
    expect(await chains()).toBe(1);
    // Retired, its home is told that too: an organization's agent leaves its members by it.
    const retired = async () =>
      (await told()).filter(
        (e) =>
          field(e, "type") === "account/retired" &&
          field(e, "accountId") === id,
      ).length;
    expect(await retired()).toBe(0);
    expect(
      (await call(agentStub(id), "person", "POST", "/retire", { reason: null }))
        .status,
    ).toBe(202);
    expect(await retired()).toBe(1);
  });

  it("is adopted by an org's owner when its creator left the org, and by no one else", async () => {
    await makeWorld(AGENTS_FIXTURES.create);
    for (const account of ["org", "stranger"] as const)
      expect((await construct(account)).status).toBe(201);
    await setMembers("org", ["person", "stranger"], []);
    const made = await call(stubOf("org"), "stranger", "POST", "/agents", {
      name: "deployer",
      displayName: null,
      budget: null,
      given: null,
    });
    expect(made.status).toBe(201);
    const id = field(made.body, "agent", "accountId");
    if (typeof id !== "number") throw new Error("no agent");
    // An agent the deployer made: its chain names the stranger above the deployer.
    const helperMade = await call(
      stubOf("org"),
      "stranger",
      "POST",
      "/agents",
      {
        name: "helper",
        displayName: null,
        budget: null,
        given: null,
      },
    );
    const helper = field(helperMade.body, "agent", "accountId");
    if (typeof helper !== "number") throw new Error("no helper");
    await runInDurableObject(agentStub(helper), (_i, state) => {
      state.storage.sql
        .exec(
          "UPDATE AgentTree SET creatorId = ?, chain = ? WHERE accountId = ? RETURNING accountId",
          id,
          JSON.stringify([id, ACCOUNTS.stranger]),
          helper,
        )
        .toArray();
    });
    await runInDurableObject(agentStub(id), (_i, state) => {
      state.storage.sql
        .exec(
          "INSERT INTO TreeChild (childId, addedAt) VALUES (?, 0) RETURNING childId",
          helper,
        )
        .toArray();
    });
    // The stranger leaves the org; the agent they made is the org's to take back.
    await setMembers("org", ["person"], []);
    const adopt = (as: "person" | "stranger") =>
      call(agentStub(id), as, "PUT", "/creator", {
        creatorId: ACCOUNTS[as],
      });
    expect((await adopt("stranger")).status).toBe(403);
    // Not for someone else, and not on a fine-grained token.
    expect(
      (
        await call(agentStub(id), "person", "PUT", "/creator", {
          creatorId: ACCOUNTS.stranger,
        })
      ).status,
    ).toBe(422);
    const narrow = await agentStub(id).fetch("https://auth/creator", {
      method: "PUT",
      headers: {
        Authorization:
          "Bearer " + (await principalSeal("person", "fine-grained")),
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ creatorId: ACCOUNTS.person }),
    });
    await narrow.body?.cancel();
    expect(narrow.status).toBe(403);
    const adopted = await adopt("person");
    expect(adopted.status).toBe(200);
    expect(adopted.body).toEqual({
      accountId: id,
      creatorId: ACCOUNTS.person,
      chain: [ACCOUNTS.person],
      // The stranger was shown it when they made the agent, so it works no more.
      endedTokens: [
        { name: "first", madeBy: ACCOUNTS.stranger, lastUsedAt: null },
      ],
    });
    const children = async (who: "person" | "stranger") =>
      runInDurableObject(stubOf(who), (_i, state) =>
        state.storage.sql
          .exec<{ childId: number }>("SELECT childId FROM TreeChild")
          .toArray()
          .map((r) => r.childId),
      );
    expect(await children("person")).toContain(id);
    // The directory says who it answers to now, before its queue has run.
    const listed = await env.directory
      .prepare("SELECT maker_id FROM agents WHERE id = ?")
      .bind(id)
      .first<{ maker_id: number }>();
    expect(listed?.maker_id).toBe(ACCOUNTS.person);
    // Its own agents' chains follow, from its queue: the stranger is in none of them now.
    await settle(id);
    const helperTree = await call(agentStub(helper), "person", "GET", "/tree");
    expect(field(helperTree.body, "chain")).toEqual([id, ACCOUNTS.person]);
    expect(await children("stranger")).not.toContain(id);
    // A revoke cascading from the old creator no longer reaches it.
    const cascade = await agentStub(id).fetch("https://auth/revoke", {
      method: "POST",
      headers: {
        Authorization:
          "Bearer " +
          (await serviceSeal("auth", "cascade", { for: ACCOUNTS.stranger })),
      },
    });
    await cascade.body?.cancel();
    expect(cascade.status).toBe(403);
    // Retired, it's adopted by no one.
    expect(
      (await call(agentStub(id), "person", "POST", "/retire", { reason: null }))
        .status,
    ).toBe(202);
    expect((await adopt("person")).status).toBe(409);
  });

  it("tells what one person said to it to nobody else who starts it, but for whoever it answers to", async () => {
    await makeWorld(AGENTS_FIXTURES.create);
    for (const account of ["org", "stranger"] as const)
      expect((await construct(account)).status).toBe(201);
    await setMembers("org", ["person", "stranger"], []);
    await storeRunner("org", false);
    const made = await call(stubOf("org"), "stranger", "POST", "/agents", {
      name: "deployer",
      displayName: null,
      budget: null,
      given: null,
    });
    const id = field(made.body, "agent", "accountId");
    if (typeof id !== "number") throw new Error("no agent");
    await runInDurableObject(stubOf("org"), (_i, state) => {
      for (const starts of [ACCOUNTS.person, ACCOUNTS.stranger, ACCOUNTS.admin])
        state.storage.sql.exec(
          "INSERT INTO RunnerAllowed (accountId, runnerId, allowedId, addedBy, addedAt) VALUES (?, 'r1', ?, ?, 0)",
          ACCOUNTS.org,
          starts,
          ACCOUNTS.person,
        );
    });
    /** What the session says it was asked, in the start's own answer and read again. */
    const begin = async (as: "person" | "stranger", message: string | null) => {
      const started = await call(agentStub(id), as, "POST", "/session", {
        runner: null,
        goal: null,
        message,
        fresh: false,
        resume: true,
      });
      expect(started.status, JSON.stringify(started.body)).toBe(202);
      const read = await call(agentStub(id), as, "GET", "/session");
      expect(field(read.body, "message")).toBe(field(started.body, "message"));
      return field(read.body, "message");
    };
    const asks = async (as: "person" | "stranger") =>
      field((await call(agentStub(id), as, "GET", "/session")).body, "message");
    const kept = () =>
      runInDurableObject(
        agentStub(id),
        (_i, state) => SessionSql.selectNewest(state.storage.sql, id)?.message,
      );
    /** Stopped, on a computer that's gone since: the next start is told what this one was. */
    const ended = () =>
      runInDurableObject(agentStub(id), (_i, state) => {
        state.storage.sql
          .exec(
            "UPDATE Session SET state = 'ended', stopCause = 'stopped', endedAt = since, nativeId = 'n1', runner = 'gone' " +
              "WHERE endedAt IS NULL RETURNING id",
          )
          .toArray();
      });

    // Its maker's words go with the next start, whoever makes that and however many there are.
    expect(await begin("stranger", "Try the tides.")).toBe("Try the tides.");
    for (const _ of [1, 2]) {
      await ended();
      expect(await begin("person", null)).toBeNull();
      expect(await kept()).toBe("Try the tides.");
      expect(await asks("stranger")).toBe("Try the tides.");
    }
    // A start's own words are its own, and its maker, whom it answers to, reads them too.
    await ended();
    expect(await begin("person", "Now the moon.")).toBe("Now the moon.");
    expect(await asks("stranger")).toBe("Now the moon.");
    await ended();
    expect(await begin("stranger", null)).toBe("Now the moon.");
    expect(await asks("person")).toBe("Now the moon.");
    await ended();

    // A goal's brief before them stays whoever set it's.
    const body = "Only the web, and say nothing of the price.";
    const set = await call(agentStub(id), "stranger", "PUT", "/goal", {
      goal: { sentence: "Ship it", body, issue: null },
    });
    expect(set.status, JSON.stringify(set.body)).toBe(200);
    expect(await begin("person", "Go on.")).toBe("Go on.");
    expect(await kept()).toContain(body);
    expect(await asks("stranger")).toContain(body);
    await ended();
    expect(await begin("person", null)).toBe("Go on.");
    expect(await kept()).toContain(body);
    await ended();
    const other = await call(agentStub(id), "stranger", "PUT", "/goal", {
      goal: { sentence: "Ship it all", body, issue: null },
    });
    expect(other.status, JSON.stringify(other.body)).toBe(200);
    expect(await begin("person", null)).toBeNull();
    expect(await kept()).toBe(body);
    await ended();

    // Nor is it told to whoever said Not yet since: they're answered that, and the agent has both.
    const judged = await call(agentStub(id), "admin", "POST", "/goal/calls", {
      verdict: "not_yet",
      reason: "The web is slow.",
    });
    expect(judged.status, JSON.stringify(judged.body)).toBe(201);
    const again = await call(agentStub(id), "admin", "POST", "/session", {
      runner: null,
      goal: null,
      message: null,
      fresh: false,
      resume: true,
    });
    expect(again.status, JSON.stringify(again.body)).toBe(202);
    expect(field(again.body, "message")).toBe("Not yet: The web is slow.");
    expect(await kept()).toContain(body);
    expect(await asks("stranger")).toContain(body);
  });

  it("is read by its adopter from the adoption on: its transcripts, briefs and goals; its maker is told, and reads no more", async () => {
    await makeWorld(AGENTS_FIXTURES.create);
    for (const account of ["org", "stranger"] as const)
      expect((await construct(account)).status).toBe(201);
    await setMembers("org", ["person", "stranger"], []);
    const made = await call(stubOf("org"), "stranger", "POST", "/agents", {
      name: "deployer",
      displayName: null,
      budget: null,
      given: null,
    });
    const id = field(made.body, "agent", "accountId");
    if (typeof id !== "number") throw new Error("no agent");
    const session = async (
      name: string,
      by: "person" | "stranger",
      resumes: string | null = null,
    ) => {
      await runInDurableObject(agentStub(id), (_i, state) => {
        SessionSql.insert(
          state.storage.sql,
          {
            accountId: id,
            id: name,
            runner: "r1",
            runnerOwnerId: ACCOUNTS.org,
            startedBy: ACCOUNTS[by],
            goal: null,
            message: "brief of " + name,
            renews: null,
            resumes,
            metered: false,
            place: "computer",
          },
          Date.now(),
        );
      });
      // The next thing that happens is later, and never in the same millisecond.
      await new Promise((r) => setTimeout(r, 5));
    };
    const adopt = async (as: "person" | "stranger") => {
      const adopted = await call(agentStub(id), as, "PUT", "/creator", {
        creatorId: ACCOUNTS[as],
      });
      expect(adopted.status).toBe(200);
      await new Promise((r) => setTimeout(r, 5));
    };
    const goal = async (as: "person" | "stranger", body: string) => {
      const set = await call(agentStub(id), as, "PUT", "/goal", {
        goal: { sentence: "Ship it", body, issue: null },
      });
      expect(set.status, JSON.stringify(set.body)).toBe(200);
      await new Promise((r) => setTimeout(r, 5));
    };
    const reads = async (as: "person" | "stranger", name: string) =>
      await call(agentStub(id), as, "GET", `/transcripts/${name}?from=0`);
    const bodies = async (as: "person" | "stranger") => {
      const { body } = await call(
        agentStub(id),
        as,
        "GET",
        "/goal/history?limit=10",
      );
      const acts = field(body, "acts");
      return Array.isArray(acts)
        ? acts.map((a: unknown) => field(a, "goal", "body"))
        : body;
    };

    await goal("stranger", "the maker's brief");
    await session("before", "stranger");
    expect((await reads("stranger", "before")).status).toBe(200);
    expect((await reads("person", "before")).status).toBe(404);

    await adopt("person");
    const earlier = await reads("person", "before");
    const none = await reads("person", "nosuch");
    expect(earlier).toEqual(none);
    expect(earlier.status).toBe(404);
    expect(
      (await call(agentStub(id), "person", "GET", "/session")).body,
    ).toEqual(expect.objectContaining({ id: "before", message: null }));
    expect(await bodies("person")).toEqual([null]);

    await goal("person", "the adopter's brief");
    const end = (name: string) =>
      runInDurableObject(agentStub(id), (_i, state) => {
        SessionSql.move(
          state.storage.sql,
          { accountId: id, id: name },
          "ended",
          Date.now(),
          {},
        );
      });
    await end("before");
    // A session that goes on with the conversation from before may hold it, or a summary of it: its
    // adopter doesn't read it, nor one that goes on with that. One that started afresh after all, they do.
    const answer = (name: string, why: string) =>
      runInDurableObject(agentStub(id), (_i, state) => {
        SessionSql.setResumed(
          state.storage.sql,
          { accountId: id, id: name },
          why,
        );
      });
    await session("resumed", "person", "before");
    expect((await reads("person", "resumed")).status).toBe(404);
    // Its first answer stands, whatever a later running move says.
    for (const why of [
      "resumed",
      "resumed outside githost",
      "fresh: its folder had been cleared away",
    ]) {
      await answer("resumed", why);
      expect((await reads("person", "resumed")).status, why).toBe(404);
    }
    await end("resumed");
    await session("again", "person", "resumed");
    expect((await reads("person", "again")).status).toBe(404);
    await answer("again", "fresh: its folder had been cleared away");
    expect((await reads("person", "again")).status).toBe(200);
    await end("again");
    await session("after", "person");
    expect((await reads("person", "after")).status).toBe(200);
    expect(await bodies("person")).toEqual(["the adopter's brief", null]);
    // Its maker owns the organization still, and reads its transcripts no more: not the ones from
    // before either. The brief they wrote stays theirs.
    expect((await reads("stranger", "before")).status).toBe(404);
    expect((await reads("stranger", "after")).status).toBe(404);
    expect(await bodies("stranger")).toEqual([null, "the maker's brief"]);

    // On the agent's record, by whoever adopted it.
    const moves = await runInDurableObject(agentStub(id), (_i, state) =>
      AuditSql.selectAfter(state.storage.sql, 0, 50)
        .map((r) => r.entry)
        .filter((e) => e.what === "creator"),
    );
    expect(moves.map((e) => [e.by?.id, e.before, e.after])).toEqual([
      [
        ACCOUNTS.person,
        { creator: ACCOUNTS.stranger },
        { creator: ACCOUNTS.person },
      ],
    ]);
    await settle(id, 16);
    const told = (
      await sentTo(env.InboxDomain, "i" + String(ACCOUNTS.stranger))
    )
      .map((s) => s.body)
      // This agent's alone: one an earlier test made can tell of its own adoption late, on a busy machine.
      .filter((b) =>
        String(field(b, "event")).startsWith(`adopted:${String(id)}:`),
      );
    expect(told).toEqual([
      expect.objectContaining({
        subject: {
          type: "AccountNotice",
          title:
            "mona took over octo-org/deployer. octo-org/deployer was at work on a computer, so githost stopped octo-org/deployer there. Anything octo-org/deployer hadn't pushed is being saved to githost, on a branch named ended/octo-org/deployer/…, and octo-org/deployer's folder is still on that computer. This token of octo-org/deployer's has ended: first. octo-org/deployer answers to mona now, and you can't read octo-org/deployer's conversations anymore",
          url: "/agents/octo-org/deployer",
        },
      }),
    ]);

    // Adopted back, they read from then on, as anyone would.
    await adopt("stranger");
    expect((await reads("stranger", "before")).status).toBe(404);
    expect((await reads("stranger", "after")).status).toBe(404);

    // Past the sessions it keeps, each is read by who read it before, and by nobody else (githost#765).
    await adopt("person");
    await end("after");
    await session("latest", "person");
    await end("latest");
    await runInDurableObject(agentStub(id), (_i, state) => {
      makePast(state.storage.sql, id);
      const kept = SessionSql.select(state.storage.sql, {
        accountId: id,
        id: "latest",
      });
      expect(kept).toBeUndefined();
    });
    for (const name of ["before", "resumed", "again", "after"])
      expect((await reads("person", name)).status, name).toBe(404);
    expect((await reads("person", "latest")).status).toBe(200);
    expect((await reads("stranger", "latest")).status).toBe(404);
    // One that goes on with a past one began when that did.
    await session("onward", "person", "before");
    expect((await reads("person", "onward")).status).toBe(404);
  });

  it("doesn't name an org's agent after one of its teams", async () => {
    await makeWorld(AGENTS_FIXTURES.create);
    expect((await construct("org")).status).toBe(201);
    await setTeams("org", ["reviewers"]);
    const body = (name: string) => ({
      name,
      displayName: null,
      budget: null,
      given: null,
    });
    const team = await call(
      stubOf("org"),
      "person",
      "POST",
      "/agents",
      body("reviewers"),
    );
    expect(team.status).toBe(422);
    expect(field(team.body, "type")).toBe("already_exists");
    expect(
      (await call(stubOf("org"), "person", "POST", "/agents", body("deployer")))
        .status,
    ).toBe(201);
  });

  it("an administrator's revoke is undone only by an administrator, and an owner's restore after it is outranked", async () => {
    await makeWorld(AGENTS_FIXTURES.create);
    const { id } = await makeAgent("kept");
    expect((await call(agentStub(id), "admin", "POST", "/revoke")).status).toBe(
      200,
    );
    // The owner revoking it again doesn't lower the rank.
    expect(
      (await call(agentStub(id), "person", "POST", "/revoke")).status,
    ).toBe(200);
    const byOwner = await call(agentStub(id), "person", "POST", "/restore");
    expect(byOwner.status).toBe(403);
    expect(field(byOwner.body, "type")).toBe("outranked");
    expect(
      (await call(agentStub(id), "admin", "POST", "/restore")).status,
    ).toBe(200);
    // Restored, the rank is gone: the owner's own revoke is the owner's to undo.
    expect(
      (await call(agentStub(id), "person", "POST", "/revoke")).status,
    ).toBe(200);
    expect(
      (await call(agentStub(id), "person", "POST", "/restore")).status,
    ).toBe(200);
  });

  it("is neither revoked nor retired on a fine-grained token, its owner's or an administrator's", async () => {
    await makeWorld(AGENTS_FIXTURES.create);
    const { id, token } = await makeAgent("kept");
    for (const as of ["person", "admin"] as const)
      for (const [path, body] of [
        ["/revoke", null],
        ["/retire", { reason: null }],
      ] as const) {
        const r = await agentStub(id).fetch("https://auth" + path, {
          method: "POST",
          headers: {
            Authorization:
              "Bearer " + (await principalSeal(as, "fine-grained")),
            ...(body === null ? {} : { "Content-Type": "application/json" }),
          },
          ...(body === null ? {} : { body: JSON.stringify(body) }),
        });
        await r.body?.cancel();
        expect(r.status, as + " " + path).toBe(403);
      }
    expect(await verifies(id, token)).toBe(true);
  });

  it("is never made on a fine-grained token, whose holder would get a full one", async () => {
    await makeWorld(AGENTS_FIXTURES.create);
    const made = await stubOf("person").fetch("https://auth/agents", {
      method: "POST",
      headers: {
        Authorization:
          "Bearer " + (await principalSeal("person", "fine-grained")),
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        name: "minted",
        displayName: null,
        budget: null,
        given: null,
      }),
    });
    await made.body?.cancel();
    expect(made.status).toBe(403);
  });
});

describe("a token of an agent that ended", () => {
  const BAD = { type: "bad_credentials", message: "Bad credentials" };

  it("is told the agent was revoked, and when, the same for one below it; a near miss isn't", async () => {
    await makeWorld(AGENTS_FIXTURES.create);
    const one = await makeAgent("one");
    expect(await refusal(one.id, nearMiss(one.token))).toEqual(BAD);

    await call(agentStub(one.id), "person", "POST", "/revoke");
    const ended = await refusal(one.id, one.token);
    expect(field(ended, "type")).toBe("agent-revoked");
    expect(field(ended, "message")).toMatch(
      /^This agent was revoked at \d{4}-\d\d-\d\dT\d\d:\d\d:\d\dZ$/,
    );
    expect(await refusal(one.id, nearMiss(one.token))).toEqual(BAD);

    // Restored, with a new token: the old one is a dead token of a live agent.
    await call(agentStub(one.id), "person", "POST", "/restore");
    expect(await refusal(one.id, one.token)).toEqual(BAD);
  });

  it("is told by an account above it being revoked in the same words, naming nobody", async () => {
    await makeWorld(AGENTS_FIXTURES.create);
    const one = await makeAgent("one");
    await call(stubOf("person"), "admin", "POST", "/revoke");
    await runDurableObjectAlarm(stubOf("person"));
    const ended = await refusal(one.id, one.token);
    expect(field(ended, "type")).toBe("agent-revoked");
    expect(field(ended, "message")).toMatch(
      /^This agent was revoked at [\dT:-]+Z$/,
    );
  });

  it("is told the agent was retired", async () => {
    await makeWorld(AGENTS_FIXTURES.create);
    const one = await makeAgent("one");
    const retired = await call(agentStub(one.id), "person", "POST", "/retire", {
      reason: null,
    });
    expect(retired.status).toBe(202);
    // The answer says whether it was retired already, so a repeat can say so at once.
    expect(retired.body).toEqual({ already: false });
    const again = await call(agentStub(one.id), "person", "POST", "/retire", {
      reason: null,
    });
    expect([again.status, again.body]).toEqual([202, { already: true }]);
    const ended = await refusal(one.id, one.token);
    expect(field(ended, "type")).toBe("agent-retired");
    expect(field(ended, "message")).toMatch(
      /^This agent was retired at [\dT:-]+Z$/,
    );
  });

  /** Mona's agent, retired with nothing left to hand over, by `by`: what her Inbox was told of it. */
  const retiredBy = async (
    by: { readonly id: number; readonly owner: number | null },
    /** Before it's retired, at the agent's own object. */
    first: (sql: SqlStorage, id: number) => void = () => undefined,
  ): Promise<string[]> => {
    await makeWorld(AGENTS_FIXTURES.create);
    const one = await makeAgent("one");
    await runInDurableObject(agentStub(one.id), (_i, state) => {
      first(state.storage.sql, one.id);
    });
    // The first to retire it is who did, whoever makes this call.
    await runInDurableObject(agentStub(one.id), (_i, state) => {
      TreeSql.setRetiredBy(state.storage.sql, { login: "someone", ...by });
    });
    await call(agentStub(one.id), "person", "POST", "/retire", {
      reason: null,
    });
    await settle(one.id, 16);
    return (await sentTo(env.InboxDomain, "i" + String(ACCOUNTS.person)))
      .map((sent) => JSON.stringify(sent.body))
      .filter((body) => body.includes("was retired"));
  };

  const loose = {
    folder: "/files",
    runner: "r1",
    repository: null,
    why: "in no repository",
    download: { name: "left-files.zip", bytes: 483, files: 3, missing: null },
    tries: 0,
  };
  const other = { id: ACCOUNTS.stranger, owner: null };

  it("says in that line how many files it left in no repository, and opens them", async () => {
    const told = await retiredBy(other, (sql) => {
      LeftSql.put(sql, loose);
    });
    expect(told).toHaveLength(1);
    expect(told[0]).toContain(
      '"title":"mona/one was retired, and left 3 files in no repository"',
    );
    expect(told[0]).toContain('"url":"/agents/mona/one#left"');
    expect(told[0]).toContain('"reason":"state_change"');
  });

  it("leaves them to the line about its unsaved work where there's one", async () => {
    const told = await retiredBy(other, (sql) => {
      LeftSql.put(sql, loose);
      LeftSql.put(sql, { ...loose, folder: "site", repository: "mona/r501" });
    });
    expect(told).toHaveLength(1);
    expect(told[0]).toContain('"title":"mona/one was retired"');
  });

  it("waits for githost's machine to say what it kept, and then tells it once", async () => {
    let one = 0;
    const told = await retiredBy(other, (sql, id) => {
      one = id;
      makePast(sql, id);
      sql.exec(
        "UPDATE Session SET retiredWork = 'later', place = 'githost' WHERE accountId = ? AND id = (SELECT max(id) FROM Session)",
        id,
      );
    });
    expect(told).toEqual([]);
    await runInDurableObject(agentStub(one), async (_i, state) => {
      const { sql } = state.storage;
      LeftSql.put(sql, loose);
      sql.exec("UPDATE Session SET retiredWork = NULL");
      sql.exec(
        "UPDATE actor_queue SET scheduled = 0 WHERE type = 'tree/notice'",
      );
      await state.storage.setAlarm(Date.now());
    });
    await runDurableObjectAlarm(agentStub(one));
    const after = (await sentTo(env.InboxDomain, "i" + String(ACCOUNTS.person)))
      .map((sent) => JSON.stringify(sent.body))
      .filter((body) => body.includes("was retired"));
    expect(after).toHaveLength(1);
    expect(after[0]).toContain("left 3 files in no repository");
  });

  it("is information to its creator when somebody else retired it and it left them nothing", async () => {
    const told = await retiredBy({ id: ACCOUNTS.stranger, owner: null });
    expect(told).toHaveLength(1);
    expect(told[0]).toContain('"title":"mona/one was retired"');
    expect(told[0]).toContain('"reason":"state_change"');
    expect(told[0]).toContain('"url":"/agents/mona/one"');
    expect(told[0]).not.toContain('"quiet"');
  });

  it("isn't told to who retired it themselves, and arrives read when an agent of theirs did (githost#821)", async () => {
    expect(await retiredBy({ id: ACCOUNTS.person, owner: null })).toEqual([]);
    const byTheirs = await retiredBy({
      id: 2 ** 40 + 900,
      owner: ACCOUNTS.person,
    });
    expect(byTheirs).toHaveLength(1);
    expect(byTheirs[0]).toContain('"quiet":true');
  });
});

describe("revoking a person", () => {
  it("takes their agents with them, and the directory marks them", async () => {
    await makeWorld(AGENTS_FIXTURES.create);
    const first = await makeAgent("one");
    const second = await makeAgent("two");

    const revoked = await call(stubOf("person"), "admin", "POST", "/revoke");
    expect(revoked.status).toBe(200);

    // The person's saga marks the directory and revokes each agent; each agent's own saga then
    // tells the person's list.
    await runDurableObjectAlarm(stubOf("person"));
    expect(await verifies(first.id, first.token)).toBe(false);
    expect(await verifies(second.id, second.token)).toBe(false);
    const row = await env.directory
      .prepare("SELECT revoked FROM accounts WHERE id = ?")
      .bind(ACCOUNTS.person)
      .first<{ revoked: number }>();
    expect(row?.revoked).toBe(1);

    // The cascade is done: GET /tree at the person shows none running.
    const state = await runInDurableObject(stubOf("person"), (_instance, s) =>
      s.storage.sql
        .exec<{ cascadeAt: number | null; reached: number }>(
          "SELECT cascadeAt, reached FROM TreeState WHERE id = 1",
        )
        .one(),
    );
    expect(state).toEqual({ cascadeAt: null, reached: 2 });
  });
});

describe("revoking an agent", () => {
  it("says it's reaching the agents below only when there are some (githost#916)", async () => {
    await makeWorld(AGENTS_FIXTURES.create);
    const alone = await makeAgent("one");
    const lead = await makeAgent("two");
    await runInDurableObject(agentStub(lead.id), (_i, state) => {
      TreeSql.insertChild(state.storage.sql, alone.id, 1);
    });
    const cascade = async (id: number) => {
      const revoked = await call(agentStub(id), "person", "POST", "/revoke");
      expect(revoked.status).toBe(200);
      // Read before its queue has run, as the page is after the press.
      const tree = await call(agentStub(id), "person", "GET", "/tree");
      return field(tree.body, "cascade");
    };
    expect(await cascade(alone.id)).toBeNull();
    expect(field(await cascade(lead.id), "kind")).toBe("revoke");
  });
});

/** Make `id`'s next step due now, as waiting for it would. */
const stepDue = (id: number): Promise<void> =>
  runInDurableObject(agentStub(id), async (_instance, state) => {
    state.storage.sql
      .exec(
        "UPDATE actor_queue SET scheduled = 0 WHERE type = 'tree/step' RETURNING messageId",
      )
      .toArray();
    if ((await state.storage.getAlarm()) !== null)
      await state.storage.setAlarm(Date.now());
  });

/** Run `id`'s alarms until its saga owes nothing (or `max` runs). */
/** What waits to be said at `id` is said now. */
async function sayNow(id: number): Promise<void> {
  await runInDurableObject(agentStub(id), async (_i, state) => {
    state.storage.sql.exec(
      "UPDATE actor_queue SET scheduled = 0 WHERE type = 'tree/notice'",
    );
    await state.storage.setAlarm(Date.now());
  });
  await settle(id, 16);
}

async function settle(id: number, max = 8): Promise<void> {
  for (let i = 0; i < max; i++) {
    await stepDue(id);
    const ran = await runDurableObjectAlarm(agentStub(id));
    if (!ran) return;
  }
}

describe("retiring an agent", () => {
  it("frees its name, moves its children up and hands its repositories to its owner", async () => {
    await makeWorld(AGENTS_FIXTURES.create);
    const lead = await makeAgent("lead");
    const helper = await makeAgent("helper");
    const sentry = await makeAgent("sentry");
    const person = ACCOUNTS.person;

    // The helper and the sentry were the lead's: their tree rows say so, and the lead records them.
    for (const child of [helper, sentry]) {
      await runInDurableObject(agentStub(child.id), (_instance, state) => {
        state.storage.sql
          .exec(
            "UPDATE AgentTree SET creatorId = ?, chain = ? WHERE accountId = ? RETURNING accountId",
            lead.id,
            JSON.stringify([lead.id, person]),
            child.id,
          )
          .toArray();
      });
      await runInDurableObject(agentStub(lead.id), (_instance, state) => {
        state.storage.sql
          .exec(
            "INSERT INTO TreeChild (childId, addedAt) VALUES (?, 1) RETURNING childId",
            child.id,
          )
          .toArray();
      });
    }
    // The sentry was retired first, so it moves up for the record but reports to nobody (#719).
    expect(
      (
        await call(agentStub(sentry.id), "person", "POST", "/retire", {
          reason: null,
        })
      ).status,
    ).toBe(202);
    await settle(sentry.id);
    // Two repositories are the lead's in the person's Tenant, and one is the person's own.
    await runInDurableObject(
      env.TenantDomain.getByName("t" + String(person)),
      async (_instance, state) => {
        await state.storage.put("repos", [
          { repoId: 11, ownerId: lead.id },
          { repoId: 12, ownerId: person },
          { repoId: 13, ownerId: lead.id },
        ]);
      },
    );

    // It's involved in three items in two repositories; it has two left to hand back in 21.
    await runInDurableObject(
      env.InboxDomain.getByName("i" + String(lead.id)),
      async (_instance, state) => {
        await state.storage.put("openWork", [
          { repoId: 21, key: "1" },
          { repoId: 22, key: "4" },
          { repoId: 21, key: "2" },
        ]);
      },
    );
    await runInDurableObject(
      env.RepoDomain.getByName("r21"),
      async (_instance, state) => {
        await state.storage.put("work", 2);
      },
    );
    await runInDurableObject(
      env.RepoDomain.getByName("r22"),
      async (_instance, state) => {
        await state.storage.put("unreached", true);
      },
    );
    // A stranger is refused; the owner retires it, at once for its credentials.
    expect(
      (await call(agentStub(lead.id), "agent", "POST", "/retire", {})).status,
    ).toBe(403);
    const retired = await call(
      agentStub(lead.id),
      "person",
      "POST",
      "/retire",
      {
        reason: null,
      },
    );
    expect(retired.status).toBe(202);
    expect(await verifies(lead.id, lead.token)).toBe(false);
    // A retired agent isn't restored.
    expect(
      (await call(agentStub(lead.id), "person", "POST", "/restore")).status,
    ).toBe(422);

    await settle(lead.id);
    await settle(helper.id);

    // The owner's list and the directory mark it retired, and the name is never given again.
    const row = await runInDurableObject(stubOf("person"), (_instance, state) =>
      state.storage.sql
        .exec<{ retiredAt: number | null }>(
          "SELECT retiredAt FROM OwnedAgent WHERE accountId = ?",
          lead.id,
        )
        .one(),
    );
    expect(typeof row.retiredAt).toBe("number");
    const dir = await env.directory
      .prepare("SELECT retired_at FROM agents WHERE id = ?")
      .bind(lead.id)
      .first<{ retired_at: number | null }>();
    expect(typeof dir?.retired_at).toBe("number");
    const again = await call(stubOf("person"), "person", "POST", "/agents", {
      name: "lead",
      displayName: null,
      budget: null,
      given: null,
    });
    expect(again.status).toBe(422);
    expect(field(again.body, "type")).toBe("already_exists");

    // The helper moved up to the person, who records it.
    const tree = await call(agentStub(helper.id), "person", "GET", "/tree");
    expect(field(tree.body, "creatorId")).toBe(person);
    expect(field(tree.body, "chain")).toEqual([person]);
    // Its home was told the new chain on its stream (account/chain): who may read its pages there.
    const chains = (await sentTo(env.TenantDomain, "t" + String(person)))
      .filter((sent) => sent.path === "/replication/deliver")
      .flatMap((sent) => {
        const events: unknown = field(sent.body, "events");
        return Array.isArray(events)
          ? events.map((e: unknown): unknown => e)
          : [];
      })
      .filter(
        (e) =>
          field(e, "type") === "account/chain" &&
          field(e, "accountId") === helper.id,
      )
      .map((e) => field(e, "chain"));
    expect(chains.at(-1)).toEqual([person]);
    const recorded = await runInDurableObject(stubOf("person"), (_i, state) =>
      state.storage.sql
        .exec("SELECT childId FROM TreeChild WHERE childId = ?", helper.id)
        .toArray(),
    );
    expect(recorded.length).toBe(1);

    // The lead's two repositories went to the person, each once, as a retirement; the person's own
    // wasn't touched.
    for (const repoId of [11, 13]) {
      const transfers = (await sentTo(env.RepoDomain, "r" + String(repoId)))
        .filter((t) => t.path === "/transfer")
        .map((t) => t.body);
      expect(transfers.length).toBeGreaterThan(0);
      expect(transfers[0]).toMatchObject({
        from: lead.id,
        to: person,
        toTenant: person,
        reason: "retire",
      });
    }
    expect(await sentTo(env.RepoDomain, "r12")).toEqual([]);

    // Then its work went to the person, naming the lead as where it came from: the page's
    // repositories visited again until none had more.
    const visits = async (repoId: number) =>
      (await sentTo(env.RepoDomain, "r" + String(repoId)))
        .filter((t) => t.path === "/hand-back")
        .map((t) => t.body);
    // Whoever retired it is named as who handed its work on (#723).
    const handBack = {
      agentId: lead.id,
      ownerId: person,
      to: { accountId: person, ownerId: null, chain: [] },
      by: { accountId: person, ownerId: null },
    };
    expect(await visits(21)).toEqual([handBack, handBack]);
    expect(await visits(22)).toEqual([handBack, handBack]);

    // And the person heard once what came to them, and what couldn't.
    const told = (await sentTo(env.InboxDomain, "i" + String(person)))
      .map((sent) => JSON.stringify(sent.body))
      .filter((body) => body.includes("was retired"));
    expect(told).toHaveLength(1);
    expect(told[0]).toContain(
      "mona/lead was retired: 2 open items were handed to you; 1 item couldn't be " +
        "handed to anyone, so nobody is on it now; 1 agent it made reports to you now",
    );
    // Ready for them, opening the work.
    expect(told[0]).toContain('"reason":"account"');
    expect(told[0]).toContain('"url":"/search?type=issues&q=is%3Aopen"');

    // The hand-back is done: GET /tree shows nothing running.
    const after = await call(agentStub(lead.id), "person", "GET", "/tree");
    expect(field(after.body, "cascade")).toBeNull();
    // It says it's retired, when and by whom, and that it had no budget to give back.
    const gone = field(after.body, "retired");
    expect(typeof field(gone, "at")).toBe("number");
    expect(typeof field(gone, "by")).toBe("string");
    expect(field(gone, "returned")).toBeNull();
    // A retired agent's reads still answer: its budget and ledger, its sessions and its tree.
    for (const path of ["/budget", "/session/list", "/tree"])
      expect(
        (await call(agentStub(lead.id), "person", "GET", path)).status,
        path,
      ).toBe(200);
  });

  it("hands back what was asked of it just before it retired, and a second retirement changes nothing", async () => {
    await makeWorld(AGENTS_FIXTURES.create);
    const { person } = ACCOUNTS;
    const lead = await makeAgent("lead");
    const retire = () =>
      call(agentStub(lead.id), "person", "POST", "/retire", { reason: null });
    expect((await retire()).status).toBe(202);
    // Everything due at once is done: a review asked of it a moment ago is still on its way to its Inbox.
    for (let i = 0; i < 8; i++) await runDurableObjectAlarm(agentStub(lead.id));
    await runInDurableObject(
      env.InboxDomain.getByName("i" + String(lead.id)),
      async (_instance, state) => {
        await state.storage.put("openWork", [{ repoId: 51, key: "1" }]);
      },
    );
    await settle(lead.id);
    const handed = async () =>
      (await sentTo(env.RepoDomain, "r51")).filter(
        (t) => t.path === "/hand-back",
      );
    expect(await handed()).toHaveLength(1);
    const told = async () =>
      (await sentTo(env.InboxDomain, "i" + String(person)))
        .map((sent) => JSON.stringify(sent.body))
        .filter((body) => body.includes("was retired"));
    expect(await told()).toHaveLength(1);
    expect((await told())[0]).toContain("1 open item was handed to you");

    // One that left nothing behind, retired twice: its maker still hears once.
    const idle = await makeAgent("idle");
    await runInDurableObject(agentStub(idle.id), (_i, state) => {
      TreeSql.setRetiredBy(state.storage.sql, {
        login: "someone",
        id: ACCOUNTS.stranger,
        owner: null,
      });
    });
    for (let i = 0; i < 2; i++) {
      const again = await call(
        agentStub(idle.id),
        "person",
        "POST",
        "/retire",
        { reason: null },
      );
      expect(again.status).toBe(202);
      await settle(idle.id);
    }
    expect(
      (await told()).filter((body) => body.includes("mona/idle was retired")),
    ).toHaveLength(1);
  });

  it("names the person above a maker who's an agent, and tells each what came to them", async () => {
    await makeWorld(AGENTS_FIXTURES.create);
    const lead = await makeAgent("lead");
    const helper = await makeAgent("helper");
    const { person } = ACCOUNTS;
    await runInDurableObject(agentStub(helper.id), (_instance, state) => {
      state.storage.sql
        .exec(
          "UPDATE AgentTree SET creatorId = ?, chain = ? WHERE accountId = ? RETURNING accountId",
          lead.id,
          JSON.stringify([lead.id, person]),
          helper.id,
        )
        .toArray();
    });
    await runInDurableObject(
      env.InboxDomain.getByName("i" + String(helper.id)),
      async (_instance, state) => {
        await state.storage.put("openWork", [
          { repoId: 41, key: "1" },
          { repoId: 42, key: "2" },
        ]);
      },
    );
    await runInDurableObject(
      env.RepoDomain.getByName("r42"),
      async (_instance, state) => {
        await state.storage.put("above", true);
      },
    );
    const retired = await call(
      agentStub(helper.id),
      "person",
      "POST",
      "/retire",
      { reason: null },
    );
    expect(retired.status).toBe(202);
    await settle(helper.id);
    const asked = (await sentTo(env.RepoDomain, "r42"))
      .filter((t) => t.path === "/hand-back")
      .map((t) => t.body);
    expect(asked[0]).toEqual({
      agentId: helper.id,
      ownerId: person,
      to: { accountId: lead.id, ownerId: person, chain: [person] },
      above: person,
      by: { accountId: person, ownerId: null },
    });
    const told = async (id: number): Promise<string[]> =>
      (await sentTo(env.InboxDomain, "i" + String(id)))
        .map((sent) => JSON.stringify(sent.body))
        .filter((body) => body.includes("was retired"));
    const maker = await told(lead.id);
    expect(maker).toHaveLength(1);
    expect(maker[0]).toContain(
      "mona/helper was retired: 1 open item was handed to you; 1 item in a " +
        "repository you can't reach went to the person above you",
    );
    const above = await told(person);
    expect(above).toHaveLength(1);
    expect(above[0]).toContain(
      "mona/helper was retired: 1 open item was handed to you, which its maker can't reach",
    );
    expect(above[0]).toContain('"reason":"account"');
  });

  it("says what couldn't be handed to anyone, when that's all there was", async () => {
    await makeWorld(AGENTS_FIXTURES.create);
    const helper = await makeAgent("helper");
    await runInDurableObject(
      env.InboxDomain.getByName("i" + String(helper.id)),
      async (_instance, state) => {
        await state.storage.put("openWork", [{ repoId: 43, key: "1" }]);
      },
    );
    await runInDurableObject(
      env.RepoDomain.getByName("r43"),
      async (_instance, state) => {
        await state.storage.put("unreached", true);
      },
    );
    const retired = await call(
      agentStub(helper.id),
      "person",
      "POST",
      "/retire",
      { reason: null },
    );
    expect(retired.status).toBe(202);
    await settle(helper.id);
    const told = (await sentTo(env.InboxDomain, "i" + String(ACCOUNTS.person)))
      .map((sent) => JSON.stringify(sent.body))
      .filter((body) => body.includes("was retired"));
    expect(told).toHaveLength(1);
    expect(told[0]).toContain(
      "mona/helper was retired: 1 item couldn't be handed to anyone, so nobody is on it now\"",
    );
    // Nothing of it is theirs to do.
    expect(told[0]).toContain('"reason":"state_change"');
  });

  it("backs off a hand-back that keeps failing, and passes over its repository in the end", async () => {
    await makeWorld(AGENTS_FIXTURES.create);
    const lead = await makeAgent("lead");
    await runInDurableObject(
      env.InboxDomain.getByName("i" + String(lead.id)),
      async (_instance, state) => {
        await state.storage.put("openWork", [{ repoId: 31, key: "1" }]);
      },
    );
    await runInDurableObject(
      env.RepoDomain.getByName("r31"),
      async (_instance, state) => {
        await state.storage.put("failing", true);
      },
    );
    const retired = await call(
      agentStub(lead.id),
      "person",
      "POST",
      "/retire",
      {
        reason: null,
      },
    );
    expect(retired.status).toBe(202);
    await settle(lead.id);
    const state = () =>
      runInDurableObject(agentStub(lead.id), (_instance, s) => ({
        tree: TreeSql.selectState(s.storage.sql),
        due: s.storage.sql
          .exec<{ scheduled: number }>(
            "SELECT scheduled FROM actor_queue WHERE type = 'tree/step'",
          )
          .toArray()
          .map((r) => r.scheduled),
      }));
    // It failed, and its next try waits: never at once, which ran it about once a second live.
    const failed = await state();
    expect(failed.tree.workPending).toBe(true);
    expect(failed.tree.attempt).toBeGreaterThan(0);
    expect(failed.due).toHaveLength(1);
    expect(failed.due[0]).toBeGreaterThan(Date.now());
    const tries = (await sentTo(env.RepoDomain, "r31")).filter(
      (t) => t.path === "/hand-back",
    ).length;
    expect(tries).toBe(failed.tree.attempt);
    // After enough failed steps in a row, the next passes the repository over and the retirement
    // settles.
    await runInDurableObject(agentStub(lead.id), (_instance, s) => {
      s.storage.sql
        .exec("UPDATE TreeState SET attempt = 12 WHERE id = 1 RETURNING id")
        .toArray();
      s.storage.sql
        .exec(
          "UPDATE actor_queue SET scheduled = 0 WHERE type = 'tree/step' RETURNING messageId",
        )
        .toArray();
    });
    await settle(lead.id);
    const settled = await state();
    expect(settled.tree.workPending).toBe(false);
    expect(settled.due).toEqual([]);
    // Whoever retired it hears that it still has work, though nothing came to them, and the line opens it.
    const told = (await sentTo(env.InboxDomain, "i" + String(ACCOUNTS.person)))
      .map((sent) => JSON.stringify(sent.body))
      .filter((body) => body.includes("was retired"));
    expect(told).toHaveLength(1);
    expect(told[0]).toContain(
      "mona/lead was retired, but githost couldn't hand over all of its open issues and pull requests. " +
        "Some are still assigned to mona/lead. Assign them to somebody else",
    );
    expect(told[0]).toContain(
      '"url":"/search?type=issues&q=is%3Aopen%20assignee%3Amona%2Flead%20involves%3Amona%2Flead"',
    );
    expect(told[0]).toContain('"reason":"account"');
  });

  it("moves up a child that joins while a page of its children is being moved, whatever its id", async () => {
    await makeWorld(AGENTS_FIXTURES.create);
    const lead = await makeAgent("lead");
    // The interleaving, built in the order the step's awaits allow it: the page reads its children
    // (ids 105 and 110), and while it awaits their moves a child that keeps its own lower id (107)
    // joins the retired account and rewinds the cursor. The page's own write must keep that.
    await runInDurableObject(agentStub(lead.id), (_instance, state) => {
      const sql = state.storage.sql;
      TreeSql.insertChild(sql, 105, 1);
      TreeSql.insertChild(sql, 110, 1);
      TreeSql.startRetire(sql);
      const page = TreeSql.selectState(sql);
      expect(TreeSql.pageChildren(sql, page.retireAfter, 10)).toEqual([
        105, 110,
      ]);

      TreeSql.insertChild(sql, 107, 2);
      TreeSql.rewindRetire(sql, 107);

      TreeSql.advanceRetireChildren(sql, {
        after: 110,
        gen: page.retireGen,
        moved: 2,
      });
      const after = TreeSql.selectState(sql);
      expect(after.retirePhase).toBe("children");
      expect(TreeSql.pageChildren(sql, after.retireAfter, 10)).toContain(107);
    });
  });
});

describe("an organization's agent", () => {
  it("is revoked, restored and retired by an owner of the organization, and no other member", async () => {
    await makeWorld(AGENTS_FIXTURES.create);
    for (const account of ["org", "stranger"] as const)
      expect((await construct(account)).status).toBe(201);
    const made = await call(stubOf("org"), "person", "POST", "/agents", {
      name: "deployer",
      displayName: null,
      budget: null,
      given: null,
    });
    expect(made.status).toBe(201);
    const id = field(made.body, "agent", "accountId");
    if (typeof id !== "number") throw new Error("no agent");

    // The stranger isn't an owner yet: refused.
    expect(
      (await call(agentStub(id), "stranger", "POST", "/revoke")).status,
    ).toBe(403);
    // Once the organization's Tenant says they own it, they may.
    await runInDurableObject(
      env.TenantDomain.getByName("t" + String(ACCOUNTS.org)),
      async (_instance, state) => {
        const owners = (await state.storage.get<number[]>("owners")) ?? [];
        await state.storage.put("owners", [...owners, ACCOUNTS.stranger]);
      },
    );
    expect(
      (await call(agentStub(id), "stranger", "POST", "/revoke")).status,
    ).toBe(200);
    expect(
      (await call(agentStub(id), "stranger", "POST", "/restore")).status,
    ).toBe(200);
    expect(
      (
        await call(agentStub(id), "stranger", "POST", "/retire", {
          reason: null,
        })
      ).status,
    ).toBe(202);
  });

  it("lists a goal in words, and why an agent was stopped, to its person's token only where that reads them", async () => {
    await makeWorld(AGENTS_FIXTURES.create);
    const { id } = await makeAgent("kid");
    await runInDurableObject(
      env.TenantDomain.getByName("t" + String(ACCOUNTS.person)),
      async (_instance, state) => {
        await state.storage.put("listing", {
          [String(id)]: {
            accountId: id,
            run: { state: "none", since: null, session: null, resting: null },
            goal: '"Mend the door"',
            spend: null,
            stop: { at: 7, by: "mona", why: "on hold" },
            incident: null,
            offline: null,
            creatorLeft: false,
            headId: ACCOUNTS.person,
            retiredAt: null,
            revokedAt: null,
            readyForYou: false,
            asks: null,
          },
        });
      },
    );
    const both = { issues: "read", pull_requests: "read" } as const;
    for (const [token, reads] of [
      ["full", true],
      [{ scopes: both, repos: "all" }, true],
      [{ scopes: { metadata: "read" }, repos: "all" }, false],
      [{ scopes: both, repos: [23] }, false],
    ] as const)
      for (const path of ["/agents", "/agents?tree=1"]) {
        const response = await stubOf("person").fetch("https://auth" + path, {
          headers: {
            Authorization: "Bearer " + (await principalSeal("person", token)),
          },
        });
        const at = path + JSON.stringify(token);
        expect(response.status, at).toBe(200);
        const [kid] = (await response.json<{ agents: Agents.Listed[] }>())
          .agents;
        expect(kid?.goal, at).toBe(reads ? '"Mend the door"' : null);
        expect(kid?.stop, at).toEqual({
          at: 7,
          by: "mona",
          ...(reads ? { why: "on hold" } : { whyWithheld: true }),
        });
      }
  });

  it("lists what an agent spends only to whoever reads its words: an owner, not another member", async () => {
    await makeWorld(AGENTS_FIXTURES.create);
    expect((await construct("org")).status).toBe(201);
    expect((await construct("stranger")).status).toBe(201);
    const made = await call(stubOf("org"), "person", "POST", "/agents", {
      name: "deployer",
      displayName: null,
      budget: null,
      given: null,
    });
    expect(made.status).toBe(201);
    const id = field(made.body, "agent", "accountId");
    if (typeof id !== "number") throw new Error("no agent");
    const org = env.TenantDomain.getByName("t" + String(ACCOUNTS.org));
    await runInDurableObject(org, async (_instance, state) => {
      await state.storage.put("owners", [ACCOUNTS.person]);
      await state.storage.put("members", [ACCOUNTS.stranger]);
      await state.storage.put("listing", {
        [String(id)]: {
          accountId: id,
          run: { state: "none", since: null, session: null, resting: null },
          spend: {
            spent: 2_000_000,
            budget: 5_000_000,
            allotted: 0,
            exhaustedAt: 7,
          },
          stop: null,
          incident: null,
          offline: null,
          creatorLeft: false,
          headId: ACCOUNTS.person,
          retiredAt: null,
          revokedAt: null,
          readyForYou: true,
          asks: null,
        },
      });
    });
    const listed = async (who: "person" | "stranger"): Promise<unknown> =>
      field((await call(stubOf("org"), who, "GET", "/agents")).body, "agents");
    // An owner reads its words, and so what it spends.
    expect(await listed("person")).toMatchObject([
      {
        budget: { spent: 2_000_000, budget: 5_000_000 },
        spendWithheld: false,
        unavailable: false,
      },
    ]);
    // Another member, not in its chain: only that it isn't available, the same for a spent budget as
    // for a stop, and withheld, never 0.
    const seen = await listed("stranger");
    expect(seen).toMatchObject([
      {
        budget: null,
        spendWithheld: true,
        unavailable: true,
        stop: null,
        readyForYou: false,
      },
    ]);
    await runInDurableObject(org, async (_instance, state) => {
      const rows = await state.storage.get<Record<string, object>>("listing");
      await state.storage.put("listing", {
        [String(id)]: {
          ...rows?.[String(id)],
          run: { state: "asleep", since: 6, session: "s1", resting: null },
          spend: null,
          stop: { at: 7, by: "mona", why: "on hold" },
        },
      });
    });
    expect(await listed("stranger")).toEqual(seen);
    // Between turns, what it waits on is for whoever reads its words too (githost#981).
    const rests = { on: ["review"], until: null, started: null };
    await runInDurableObject(org, async (_instance, state) => {
      const rows = await state.storage.get<Record<string, object>>("listing");
      await state.storage.put("listing", {
        [String(id)]: {
          ...rows?.[String(id)],
          run: { state: "running", since: 6, session: "s1", resting: 7, rests },
          stop: null,
        },
      });
    });
    expect(field(await listed("person"), "0", "session")).toMatchObject({
      resting: 7,
      rests,
    });
    const run = field(await listed("stranger"), "0", "session");
    expect(run).toMatchObject({ resting: 7 });
    expect(run).not.toHaveProperty("rests");
    await runInDurableObject(org, async (_instance, state) => {
      const rows = await state.storage.get<Record<string, object>>("listing");
      await state.storage.put("listing", {
        [String(id)]: {
          ...rows?.[String(id)],
          run: { state: "asleep", since: 6, session: "s1", resting: null },
          stop: { at: 7, by: "mona", why: "on hold" },
        },
      });
    });
    // Whoever heads its chain reads it still, once they're a member and no owner.
    await runInDurableObject(org, async (_instance, state) => {
      await state.storage.put("owners", []);
      await state.storage.put("members", [ACCOUNTS.person, ACCOUNTS.stranger]);
    });
    expect(await listed("person")).toMatchObject([
      { unavailable: false, stop: { by: "mona", why: "on hold" } },
    ]);
    // Its own answer says the same: here the row's word is all that holds it, as a spent budget is.
    const stopped = async (who: "person" | "stranger"): Promise<unknown> =>
      field((await call(agentStub(id), who, "GET", "/tree")).body, "stopped");
    expect(await stopped("stranger")).toEqual({ reason: "unavailable" });
    // Stopped, it says why to whoever heads its chain, and nothing to someone who left the organization.
    expect(
      (await call(agentStub(id), "person", "PUT", "/stop", { why: "on hold" }))
        .status,
    ).toBe(200);
    expect(await stopped("person")).toMatchObject({ why: "on hold" });
    const narrow = await agentStub(id).fetch("https://auth/tree", {
      headers: {
        Authorization:
          "Bearer " + (await principalSeal("person", "fine-grained")),
      },
    });
    const said = (await narrow.json<Agents.Tree>()).stopped;
    expect(said).toMatchObject({
      reason: "stopped",
      whyWithheld: true,
      stops: [{ whyWithheld: true }],
    });
    expect(JSON.stringify(said)).not.toContain("on hold");
    expect(await stopped("stranger")).toEqual({ reason: "unavailable" });
    await runInDurableObject(org, async (_instance, state) => {
      await state.storage.put("members", [ACCOUNTS.person]);
    });
    expect(await stopped("stranger")).toBeUndefined();
  });

  it("answers its creator only while they're still a member of the organization", async () => {
    await makeWorld(AGENTS_FIXTURES.create);
    expect((await construct("org")).status).toBe(201);
    const made = await call(stubOf("org"), "person", "POST", "/agents", {
      name: "deployer",
      displayName: null,
      budget: null,
      given: null,
    });
    expect(made.status).toBe(201);
    const id = field(made.body, "agent", "accountId");
    if (typeof id !== "number") throw new Error("no agent");
    const org = env.TenantDomain.getByName("t" + String(ACCOUNTS.org));
    const membership = async (owners: number[], members: number[]) =>
      await runInDurableObject(org, async (_instance, state) => {
        await state.storage.put("owners", owners);
        await state.storage.put("members", members);
      });

    // A member who made it, no longer an owner: their chain still answers.
    await membership([], [ACCOUNTS.person]);
    expect((await call(agentStub(id), "person", "GET", "/budget")).status).toBe(
      200,
    );
    expect(
      field(
        (await call(agentStub(id), "person", "GET", "/tree")).body,
        "stopped",
      ),
    ).not.toBeUndefined();

    // Removed from the organization: nothing over it, read or write.
    await membership([], []);
    expect((await call(agentStub(id), "person", "GET", "/budget")).status).toBe(
      403,
    );
    // Nor through a connector acting for them, which carries their id.
    const connector = await agentStub(id).fetch("https://auth/budget", {
      headers: {
        Authorization:
          "Bearer " + (await principalSeal("person", "session", true)),
      },
    });
    await connector.body?.cancel();
    expect(connector.status).toBe(403);
    expect(
      field(
        (await call(agentStub(id), "person", "GET", "/tree")).body,
        "stopped",
      ),
    ).toBeUndefined();
    expect(
      (
        await call(agentStub(id), "person", "POST", "/retire", {
          reason: null,
        })
      ).status,
    ).toBe(403);
  });
});

describe("an organization's agents, by creator", () => {
  it("are listed to the organization's members, and to the member who made them by creator", async () => {
    await makeWorld(AGENTS_FIXTURES.create);
    for (const account of ["org", "stranger"] as const)
      expect((await construct(account)).status).toBe(201);
    const made = await call(stubOf("org"), "person", "POST", "/agents", {
      name: "deployer",
      displayName: null,
      budget: null,
      given: null,
    });
    expect(made.status).toBe(201);

    const own = await call(
      stubOf("org"),
      "person",
      "GET",
      "/agents?creator=" + String(ACCOUNTS.person),
    );
    expect(own.status).toBe(200);
    expect(field(own.body, "total")).toBe(1);
    const agents = field(own.body, "agents");
    expect(Array.isArray(agents) ? agents.length : 0).toBe(1);

    // A member reads the whole list; someone who isn't one reads neither it nor a creator's.
    expect((await call(stubOf("org"), "person", "GET", "/agents")).status).toBe(
      200,
    );
    expect(
      (await call(stubOf("org"), "stranger", "GET", "/agents")).status,
    ).toBe(403);
    expect(
      (
        await call(
          stubOf("org"),
          "stranger",
          "GET",
          "/agents?creator=" + String(ACCOUNTS.person),
        )
      ).status,
    ).toBe(403);
  });
});

describe("an organization's agent's tokens", () => {
  it("are an owner of the organization's to list, make and revoke, and no other member's", async () => {
    await makeWorld(AGENTS_FIXTURES.create);
    for (const account of ["org", "stranger"] as const)
      expect((await construct(account)).status).toBe(201);
    const made = await call(stubOf("org"), "person", "POST", "/agents", {
      name: "deployer",
      displayName: null,
      budget: null,
      given: null,
    });
    expect(made.status).toBe(201);
    const id = field(made.body, "agent", "accountId");
    if (typeof id !== "number") throw new Error("no agent");

    const listed = await call(agentStub(id), "person", "GET", "/tokens");
    expect(listed.status).toBe(200);
    // An owner makes the agent fine-grained tokens, never a full-access one (as main).
    const full = await call(agentStub(id), "person", "POST", "/tokens", {
      name: "ci",
      full: true,
      permissions: {},
      repositories: "all",
      refs: null,
      paths: null,
      agentsOrg: null,
      expires: { kind: "default" },
    });
    expect(full.status).toBe(403);
    const token = await call(agentStub(id), "person", "POST", "/tokens", {
      name: "ci",
      full: false,
      permissions: {},
      repositories: "all",
      refs: null,
      paths: null,
      agentsOrg: null,
      expires: { kind: "default" },
    });
    expect(token.status).toBe(201);
    // An agent's token may last until it's revoked; its first one does.
    const lasting = await call(agentStub(id), "person", "POST", "/tokens", {
      name: "supervisor",
      full: false,
      permissions: {},
      repositories: "all",
      refs: null,
      paths: null,
      agentsOrg: null,
      expires: { kind: "never" },
    });
    expect(lasting.status).toBe(201);
    expect(field(lasting.body, "view", "expiresAt")).toBeNull();
    const all = await call(agentStub(id), "person", "GET", "/tokens");
    const tokens = field(all.body, "tokens");
    const listedTokens: readonly unknown[] = Array.isArray(tokens)
      ? tokens
      : [];
    const first = listedTokens.find((t) => field(t, "name") === "first");
    expect(first).toBeDefined();
    expect(field(first, "expiresAt")).toBeNull();
    const tokenId = field(token.body, "view", "tokenId");
    expect(
      (
        await call(
          agentStub(id),
          "person",
          "DELETE",
          "/tokens/" + String(tokenId),
        )
      ).status,
    ).toBe(204);
    // A member who isn't an owner reads none of it.
    expect(
      (await call(agentStub(id), "stranger", "GET", "/tokens")).status,
    ).toBe(403);
  });
});

describe("an organization's profile", () => {
  it("is its owners' to change, its description bounded, and its Tenant hears a new name", async () => {
    await makeWorld(AGENTS_FIXTURES.create);
    for (const account of ["org", "stranger"] as const)
      expect((await construct(account)).status).toBe(201);
    const changed = await call(stubOf("org"), "person", "PATCH", "/", {
      name: "Octo Org",
      bio: "Where the octopuses work.",
    });
    expect(changed.status).toBe(200);
    expect(field(changed.body, "bio")).toBe("Where the octopuses work.");
    const facts = (await sentTo(env.TenantDomain, "t" + String(ACCOUNTS.org)))
      .filter((s) => s.path === "/replication/deliver")
      .flatMap((s) => {
        const events = field(s.body, "events");
        if (!Array.isArray(events)) return [];
        const list: unknown[] = events;
        return list;
      })
      .filter((e) => field(e, "type") === "account/profile");
    expect(facts.map((e) => field(e, "name"))).toEqual(["Octo Org"]);
    expect(
      (
        await call(stubOf("org"), "person", "PATCH", "/", {
          bio: "x".repeat(Account.MAX_BIO + 1),
        })
      ).status,
    ).toBe(422);
    // A member who isn't an owner can't.
    expect(
      (await call(stubOf("org"), "stranger", "PATCH", "/", { bio: "mine" }))
        .status,
    ).toBe(403);
  });
});

describe("a member who left an organization", () => {
  it("loses the tokens they made for its agents; another owner's stay", async () => {
    await makeWorld(AGENTS_FIXTURES.create);
    for (const account of ["org", "stranger"] as const)
      expect((await construct(account)).status).toBe(201);
    await setMembers("org", ["person", "stranger"], []);
    // The person makes the org's agent (its first token is theirs) and a second token for it.
    const made = await call(stubOf("org"), "person", "POST", "/agents", {
      name: "deployer",
      displayName: null,
      budget: null,
      given: null,
    });
    expect(made.status).toBe(201);
    const id = field(made.body, "agent", "accountId");
    const first = field(made.body, "token", "token");
    if (typeof id !== "number" || typeof first !== "string")
      throw new Error("no agent");
    const body = {
      name: "ci",
      full: false,
      permissions: {},
      repositories: "all",
      refs: null,
      paths: null,
      agentsOrg: null,
      expires: { kind: "default" },
    };
    const mintAs = async (as: "person" | "stranger"): Promise<string> => {
      const minted = await call(agentStub(id), as, "POST", "/tokens", body);
      expect(minted.status).toBe(201);
      const token = field(minted.body, "token");
      if (typeof token !== "string") throw new Error("no token");
      return token;
    };
    const second = await mintAs("person");
    const others = await mintAs("stranger");

    // The person leaves: githost-member-left reaches the org's Account, whose walk ends theirs.
    const left = await stubOf("org").fetch("https://auth/agents/member-left", {
      method: "POST",
      headers: {
        Authorization:
          "Bearer " +
          (await serviceSeal("auth", "member-left", {
            for: ACCOUNTS.person,
          })),
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        memberId: ACCOUNTS.person,
        at: Date.now(),
        lost: "left",
      }),
    });
    expect(left.status).toBe(204);
    expect(await verifies(id, first)).toBe(true);
    await runDurableObjectAlarm(stubOf("org"));
    expect(await verifies(id, first)).toBe(false);
    expect(await verifies(id, second)).toBe(false);
    expect(await verifies(id, others)).toBe(true);
    // The walk is done: nothing left queued for it.
    expect(
      await runInDurableObject(
        stubOf("org"),
        (_instance, state) =>
          state.storage.sql
            .exec("SELECT memberId FROM MemberLeft WHERE doneAt IS NULL")
            .toArray().length,
      ),
    ).toBe(0);
  });
});

describe("an organization's agents whose creator leaves", () => {
  async function leave(at: number): Promise<void> {
    const left = await stubOf("org").fetch("https://auth/agents/member-left", {
      method: "POST",
      headers: {
        Authorization:
          "Bearer " +
          (await serviceSeal("auth", "member-left", { for: ACCOUNTS.person })),
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ memberId: ACCOUNTS.person, at }),
    });
    expect(left.status).toBe(204);
    await runDurableObjectAlarm(stubOf("org"));
  }

  it("are stopped, with the agents those made, until one is adopted; its owners are told once", async () => {
    await makeWorld(AGENTS_FIXTURES.create);
    for (const account of ["org", "stranger"] as const)
      expect((await construct(account)).status).toBe(201);
    await setMembers("org", ["person", "stranger"], []);
    const make = async (as: "person" | "stranger", name: string) => {
      const made = await call(stubOf("org"), as, "POST", "/agents", {
        name,
        displayName: null,
        budget: null,
        given: { role: "read", repos: "all" },
      });
      const id = field(made.body, "agent", "accountId");
      if (typeof id !== "number") throw new Error("no agent");
      return { id, token: String(field(made.body, "token", "token")) };
    };
    const lead = await make("person", "lead");
    await make("stranger", "theirs");
    // The lead makes one below it.
    const verified = await agentStub(lead.id).fetch("https://auth/verify", {
      method: "POST",
      headers: {
        Authorization: "Bearer " + lead.token,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ aud: ["auth"], rid: "t", meter: null }),
    });
    const seal = field(await verified.json<unknown>(), "seal");
    const below = await stubOf("org").fetch("https://auth/agents", {
      method: "POST",
      headers: {
        Authorization: "Bearer " + String(seal),
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        name: "worker",
        displayName: null,
        budget: null,
        given: { role: "read", repos: "all" },
      }),
    });
    const workerId = field(await below.json<unknown>(), "agent", "accountId");
    if (typeof workerId !== "number") throw new Error("no worker");

    const tree = async (id: number): Promise<unknown> =>
      field(
        (await call(agentStub(id), "stranger", "GET", "/tree")).body,
        "stopped",
      );
    const notices = async (): Promise<unknown> => {
      const list = await call(stubOf("org"), "stranger", "GET", "/notices");
      const rows = field(list.body, "notices");
      return Array.isArray(rows)
        ? rows.map((n: unknown) => [field(n, "title"), field(n, "url")])
        : undefined;
    };
    expect(await tree(workerId)).toBeNull();

    await setMembers("org", ["stranger"], []);
    await leave(1_000);
    const why = {
      reason: "creator_left",
      orgId: ACCOUNTS.org,
    };
    expect([await tree(lead.id), await tree(workerId)]).toEqual([why, why]);
    const org = "octo-org";
    const told = [
      [
        "mona" +
          ` left ${org}, so 2 agents there stopped: ${org}/lead, ${org}/worker. An owner can take each over, on its page, to bring it back.`,
        `/orgs/${org}/agents`,
      ],
    ];
    expect(await notices()).toEqual(told);
    await leave(1_000);
    expect(await notices()).toEqual(told);

    // An owner adopts the lead: it works again, and the one it made with it.
    const adopted = await call(
      agentStub(lead.id),
      "stranger",
      "PUT",
      "/creator",
      { creatorId: ACCOUNTS.stranger },
    );
    expect(adopted.status).toBeLessThan(300);
    for (const id of [lead.id, lead.id, workerId, ACCOUNTS.org])
      await runDurableObjectAlarm(agentStub(id));
    expect([await tree(lead.id), await tree(workerId)]).toEqual([null, null]);
    // Nobody's agent stops when someone who headed none leaves.
    await leave(2_000);
    expect(await notices()).toEqual(told);
  });
});

describe("an organization's agent's rate caps", () => {
  it("are its org's owners' to set, and not a member's who made it", async () => {
    await makeWorld(AGENTS_FIXTURES.create);
    for (const account of ["org", "stranger"] as const)
      expect((await construct(account)).status).toBe(201);
    await setMembers("org", ["person", "stranger"], []);
    const made = await call(stubOf("org"), "stranger", "POST", "/agents", {
      name: "limited",
      displayName: null,
      budget: null,
      given: null,
    });
    expect(made.status).toBe(201);
    const id = field(made.body, "agent", "accountId");
    if (typeof id !== "number") throw new Error("no agent");
    // The stranger who made it is a member now, no longer an owner.
    await setMembers("org", ["person"], ["stranger"]);
    const caps = {
      caps: { core: 1000 },
    };
    expect(
      (await call(agentStub(id), "stranger", "PUT", "/rate", caps)).status,
    ).toBe(403);
    const set = await call(agentStub(id), "person", "PUT", "/rate", caps);
    expect(set.status).toBe(200);
    expect(field(set.body, "caps", "core")).toBe(1000);
  });
});

// Last here: it leaves the stranger notices that a test above counts.
describe("an adopted agent's Remote Control", () => {
  it("runs on its old person's Claude sign-in no more once another adopts it, nor do those below it", async () => {
    await makeWorld(AGENTS_FIXTURES.create);
    for (const account of ["org", "stranger"] as const)
      expect((await construct(account)).status).toBe(201);
    await setMembers("org", ["person", "stranger"], []);
    const make = async (name: string): Promise<number> => {
      const made = await call(stubOf("org"), "stranger", "POST", "/agents", {
        name,
        displayName: null,
        budget: null,
        given: null,
      });
      const id = field(made.body, "agent", "accountId");
      if (typeof id !== "number") throw new Error("no agent");
      return id;
    };
    /** Remote Control on by the stranger, and a session of its own in `state`. */
    const under = async (
      id: number,
      place: "githost" | "computer",
      state: "running" | "asleep",
    ) => {
      await runInDurableObject(agentStub(id), (_i, s) => {
        const { sql } = s.storage;
        const now = Date.now();
        SessionSql.setRemoteControl(sql, id, {
          by: ACCOUNTS.stranger,
          at: now,
        });
        SessionSql.insert(
          sql,
          {
            accountId: id,
            id: "s-1",
            runner: "r1",
            runnerOwnerId: ACCOUNTS.org,
            startedBy: ACCOUNTS.stranger,
            goal: null,
            message: null,
            renews: null,
            resumes: null,
            metered: false,
            place,
          },
          now,
        );
        SessionSql.move(sql, { accountId: id, id: "s-1" }, state, now, {});
      });
    };
    const now = async (id: number) =>
      await runInDurableObject(agentStub(id), (_i, s) => [
        SessionSql.selectRemoteControlBy(s.storage.sql, id),
        SessionSql.selectOpen(s.storage.sql, id)?.state,
      ]);
    const adopt = async (id: number, as: "person" | "stranger") => {
      const adopted = await call(agentStub(id), as, "PUT", "/creator", {
        creatorId: ACCOUNTS[as],
      });
      expect(adopted.status, JSON.stringify(adopted.body)).toBe(200);
    };
    const running = await make("running");
    await under(running, "githost", "running");
    // Its person again: nothing of theirs changes hands.
    await adopt(running, "stranger");
    expect(await now(running)).toEqual([ACCOUNTS.stranger, "running"]);
    await adopt(running, "person");
    expect(await now(running)).toEqual([undefined, "stopping"]);
    // Asleep, no sign-in is in use.
    const asleep = await make("asleep");
    await under(asleep, "githost", "asleep");
    await adopt(asleep, "person");
    expect(await now(asleep)).toEqual([undefined, "asleep"]);
    const elsewhere = await make("elsewhere");
    await under(elsewhere, "computer", "running");
    await adopt(elsewhere, "person");
    expect(await now(elsewhere)).toEqual([undefined, "stopping"]);

    // One below an adopted one hears by its new chain (tree/rechain).
    const below = await make("below");
    await under(below, "githost", "running");
    const moved = await agentStub(below).fetch("https://auth/tree/rechain", {
      method: "POST",
      headers: {
        Authorization:
          "Bearer " +
          (await serviceSeal("auth", "tree", { for: ACCOUNTS.stranger })),
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        to: ACCOUNTS.person,
        chain: [ACCOUNTS.person],
      }),
    });
    await moved.body?.cancel();
    expect(moved.status).toBeLessThan(300);
    expect(await now(below)).toEqual([undefined, "stopping"]);
    // By the new person, so a message starts it again (goesOnAfter).
    expect(
      await runInDurableObject(
        agentStub(below),
        (_i, st) => SessionSql.selectOpen(st.storage.sql, below)?.endedBy,
      ),
    ).toBe(ACCOUNTS.person);
  });
});

describe("an agent at work on somebody's computer, as another person takes it over", () => {
  /** An organization's agent the stranger made, at work on `runner`, a computer the stranger added there. */
  const world = async () => {
    await makeWorld(AGENTS_FIXTURES.create);
    for (const account of ["org", "stranger"] as const)
      expect((await construct(account)).status).toBe(201);
    await setMembers("org", ["person", "stranger"], []);
    await runInDurableObject(stubOf("org"), (_i, state) => {
      const { sql } = state.storage;
      AuditSql.act(state.storage, { actor: NOBODY, now: Date.now() }, () => {
        for (const id of ["theirs", "shared"]) {
          RunnerSql.insert(sql, {
            accountId: ACCOUNTS.org,
            id,
            name: id + " laptop",
            kind: "local",
            capacity: 4,
            hash: crypto.randomUUID(),
            agentId: null,
            createdBy: ACCOUNTS.stranger,
            createdAt: Date.now(),
            revokedAt: null,
            revokedBy: null,
          });
        }
        RunnerSql.changeAllowed(
          sql,
          { accountId: ACCOUNTS.org, id: "shared" },
          {
            allowedId: ACCOUNTS.person,
            change: "added",
            changedBy: ACCOUNTS.stranger,
            at: Date.now(),
          },
        );
      });
    });
  };
  const make = async (
    name: string,
    runner: string,
    state: "running" | "asleep" = "running",
  ): Promise<number> => {
    const made = await call(stubOf("org"), "stranger", "POST", "/agents", {
      name,
      displayName: null,
      budget: null,
      given: null,
    });
    const id = field(made.body, "agent", "accountId");
    if (typeof id !== "number") throw new Error("no agent");
    await runInDurableObject(agentStub(id), (_i, s) => {
      const { sql } = s.storage;
      const now = Date.now();
      SessionSql.insert(
        sql,
        {
          accountId: id,
          id: "s-1",
          runner,
          runnerOwnerId: ACCOUNTS.org,
          startedBy: ACCOUNTS.stranger,
          goal: null,
          message: null,
          renews: null,
          resumes: null,
          metered: false,
          place: "computer",
        },
        now,
      );
      SessionSql.move(sql, { accountId: id, id: "s-1" }, state, now, {});
    });
    return id;
  };
  const open = async (id: number) =>
    await runInDurableObject(agentStub(id), (_i, s) => {
      const session = SessionSql.selectOpen(s.storage.sql, id);
      return [session?.state, session?.endedBy ?? null];
    });
  const adopt = async (id: number, as: "person" | "stranger") => {
    const adopted = await call(agentStub(id), as, "PUT", "/creator", {
      creatorId: ACCOUNTS[as],
    });
    expect(adopted.status, JSON.stringify(adopted.body)).toBe(200);
  };
  const noticed = async (id: number): Promise<unknown[]> => {
    await settle(id, 16);
    return (await sentTo(env.InboxDomain, "i" + String(ACCOUNTS.stranger)))
      .map((s) => s.body)
      .filter((b) => field(b, "subject", "type") === "AccountNotice")
      .map((b) => field(b, "subject", "title"));
  };

  it("stops where the computer doesn't take them, and whose it was hears which", async () => {
    await world();
    const id = await make("deployer", "theirs");
    // The same person again: nothing changes hands.
    await adopt(id, "stranger");
    expect(await open(id)).toEqual(["running", null]);
    await adopt(id, "person");
    // By the new person, so a message starts it again (goesOnAfter).
    expect(await open(id)).toEqual(["stopping", ACCOUNTS.person]);
    expect(await noticed(id)).toEqual([
      expect.stringMatching(
        /octo-org\/deployer was at work on theirs laptop, which mona can't start agents on, so githost stopped octo-org\/deployer there\. Anything octo-org\/deployer hadn't pushed is being saved to githost, on a branch named ended\/octo-org\/deployer\/…, and octo-org\/deployer's folder is still on that computer\. This token of octo-org\/deployer's has ended: first\. octo-org\/deployer answers to mona now, and you can't read octo-org\/deployer's conversations anymore$/,
      ),
    ]);
  });

  it("goes on where the computer takes them", async () => {
    await world();
    const id = await make("deployer", "shared");
    await adopt(id, "person");
    expect(await open(id)).toEqual(["running", null]);
    expect(await noticed(id)).toEqual([
      expect.not.stringContaining("computer"),
    ]);
  });

  it("stops where nobody says whether the computer takes them", async () => {
    await world();
    const id = await make("deployer", "gone");
    await adopt(id, "person");
    expect(await open(id)).toEqual(["stopping", ACCOUNTS.person]);
    expect(await noticed(id)).toEqual([
      expect.stringContaining("was at work on a computer, so githost stopped"),
    ]);
  });

  it("stops where the login it ran on was the old person's, whether or not the computer takes them", async () => {
    await world();
    const id = await make("deployer", "shared");
    await runInDurableObject(agentStub(id), (_i, s) => {
      SessionSql.setRemoteControl(s.storage.sql, id, {
        by: ACCOUNTS.stranger,
        at: Date.now(),
      });
    });
    await adopt(id, "person");
    expect(await open(id)).toEqual(["stopping", ACCOUNTS.person]);
    expect(await noticed(id)).toEqual([
      expect.stringContaining("was at work on shared laptop, so githost"),
    ]);
  });

  it("stops one asleep there that a wake asked before is on its way to", async () => {
    await world();
    const id = await make("deployer", "theirs", "asleep");
    await runInDurableObject(agentStub(id), (_i, s) => {
      SessionSql.markWoken(
        s.storage.sql,
        { accountId: id, id: "s-1" },
        ACCOUNTS.stranger,
        Date.now() + 1,
      );
    });
    await adopt(id, "person");
    expect(await open(id)).toEqual(["stopping", ACCOUNTS.person]);
  });

  it("isn't put back to work there by a renewal that failed", async () => {
    await world();
    const id = await make("deployer", "theirs");
    // A renewal under way: the one it renews is stopping, and the new one starting.
    await runInDurableObject(agentStub(id), (_i, s) => {
      const { sql } = s.storage;
      const now = Date.now();
      SessionSql.move(sql, { accountId: id, id: "s-1" }, "stopping", now, {});
      SessionSql.insert(
        sql,
        {
          accountId: id,
          id: "s-2",
          runner: "theirs",
          runnerOwnerId: ACCOUNTS.org,
          startedBy: ACCOUNTS.stranger,
          goal: null,
          message: null,
          renews: "s-1",
          resumes: null,
          metered: false,
          place: "computer",
        },
        now + 1,
      );
    });
    await adopt(id, "person");
    const stops = async (): Promise<readonly string[]> =>
      await runInDurableObject(agentStub(id), (_i, s) =>
        s.storage.sql
          .exec<{ payload: string }>(
            "SELECT payload FROM actor_queue WHERE type = 'session/stop'",
          )
          .toArray()
          .map((r) => String(field(JSON.parse(r.payload), "session"))),
      );
    // Both hear, though the renewal never reached the computer: only its beginning would have ended the old one.
    expect((await stops()).toSorted((a, b) => a.localeCompare(b))).toEqual([
      "s-1",
      "s-2",
    ]);
    await runInDurableObject(agentStub(id), (_i, s) => {
      s.storage.sql
        .exec("DELETE FROM actor_queue WHERE type = 'session/stop'")
        .toArray();
    });
    const moved = async (
      session: string,
      state: Inbound.SessionState,
      why: string,
    ) => {
      const answer = await agentStub(id).fetch("https://auth/session/moved", {
        method: "POST",
        headers: {
          Authorization:
            "Bearer " +
            (await serviceSeal("auth", "runner-queue/moved", { for: id })),
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          kind: "session/moved",
          agentId: id,
          session,
          runner: "theirs",
          seq: 1,
          state,
          why,
          nativeId: "n-" + session,
          workdir: "/work/deployer",
          kept: null,
          until: null,
          remoteControlUrl: null,
          remoteControlLink: null,
          asking: null,
          ran: null,
        } satisfies Inbound.SessionMovedMessage),
      });
      expect(answer.status, await answer.text()).toBeLessThan(300);
    };
    await moved(
      "s-2",
      "ended",
      "failed: its runner took it and never answered",
    );
    await moved("s-1", "running", Inbound.NOT_RENEWED);
    expect(
      await runInDurableObject(
        agentStub(id),
        (_i, s) =>
          SessionSql.select(s.storage.sql, { accountId: id, id: "s-1" })?.state,
      ),
    ).toBe("stopping");
    expect(await stops()).toContain("s-1");
  });

  it("asleep there, is left asleep: its next start is the new person's", async () => {
    await world();
    const id = await make("deployer", "theirs", "asleep");
    await adopt(id, "person");
    expect((await open(id))[0]).toBe("asleep");
  });

  it("stops one below the agent taken over too, and leaves one the computer takes them for", async () => {
    await world();
    for (const [name, runner, state] of [
      ["below", "theirs", "stopping"],
      ["beside", "shared", "running"],
    ] as const) {
      const id = await make(name, runner);
      const moved = await agentStub(id).fetch("https://auth/tree/rechain", {
        method: "POST",
        headers: {
          Authorization:
            "Bearer " +
            (await serviceSeal("auth", "tree", { for: ACCOUNTS.stranger })),
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          to: ACCOUNTS.person,
          chain: [ACCOUNTS.person],
        }),
      });
      await moved.body?.cancel();
      expect(moved.status).toBeLessThan(300);
      expect((await open(id))[0]).toBe(state);
    }
  });
});

describe("an agent's tokens, as another person takes it over", () => {
  const world = async () => {
    await makeWorld(AGENTS_FIXTURES.create);
    for (const account of ["org", "stranger"] as const)
      expect((await construct(account)).status).toBe(201);
    await setMembers("org", ["person", "stranger"], []);
  };
  const make = async (name: string): Promise<number> => {
    const made = await call(stubOf("org"), "stranger", "POST", "/agents", {
      name,
      displayName: null,
      budget: null,
      given: null,
    });
    const id = field(made.body, "agent", "accountId");
    if (typeof id !== "number") throw new Error("no agent");
    return id;
  };
  /** Tokens beside its first, the stranger's: by whom, null for nobody named. */
  const give = async (
    id: number,
    tokens: Readonly<Record<string, number | null>>,
  ) => {
    await runInDurableObject(agentStub(id), (_i, state) => {
      AuditSql.act(state.storage, { actor: NOBODY, now: Date.now() }, () => {
        for (const [name, madeBy] of Object.entries(tokens))
          state.storage.sql
            .exec(
              "INSERT INTO Token (accountId, tokenId, kind, name, hash, full, permissions, repositories, refs, paths, expiresAt, lastUsedAt, revokedAt, createdAt, openedBy, agentsOrg, madeBy) " +
                "SELECT accountId, ?1, kind, ?1, ?2, full, permissions, repositories, refs, paths, ?3, lastUsedAt, revokedAt, createdAt, openedBy, agentsOrg, ?4 FROM Token WHERE name = 'first' RETURNING tokenId",
              name,
              crypto.randomUUID(),
              name === "ends" ? Date.now() + 86_400_000 : null,
              madeBy,
            )
            .toArray();
      });
    });
  };
  const live = async (id: number): Promise<string[]> =>
    await runInDurableObject(agentStub(id), (_i, state) =>
      state.storage.sql
        .exec<{ name: string }>(
          "SELECT name FROM Token WHERE kind = 'p' AND revokedAt IS NULL ORDER BY name",
        )
        .toArray()
        .map((r) => r.name),
    );
  const adopt = async (id: number, as: "person" | "stranger") => {
    const adopted = await call(agentStub(id), as, "PUT", "/creator", {
      creatorId: ACCOUNTS[as],
    });
    expect(adopted.status, JSON.stringify(adopted.body)).toBe(200);
    const ended = field(adopted.body, "endedTokens");
    if (!Array.isArray(ended)) throw new Error("no ended tokens");
    return ended
      .map((t) => String(field(t, "name")))
      .toSorted((a, b) => a.localeCompare(b));
  };
  /** `child` answers to `to`, itself headed by `person`: what its maker's own saga tells it. */
  const rechain = async (
    child: number,
    from: number,
    to: number,
    chain: readonly number[],
  ) => {
    const moved = await agentStub(child).fetch("https://auth/tree/rechain", {
      method: "POST",
      headers: {
        Authorization:
          "Bearer " + (await serviceSeal("auth", "tree", { for: from })),
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ to, chain }),
    });
    expect(moved.status, await moved.text()).toBeLessThan(300);
  };
  const under = async (child: number, lead: number) => {
    await runInDurableObject(agentStub(child), (_i, state) => {
      state.storage.sql
        .exec(
          "UPDATE AgentTree SET creatorId = ?, chain = ? WHERE accountId = ? RETURNING accountId",
          lead,
          JSON.stringify([lead, ACCOUNTS.stranger]),
          child,
        )
        .toArray();
    });
    await runInDurableObject(agentStub(lead), (_i, state) => {
      state.storage.sql
        .exec(
          "INSERT INTO TreeChild (childId, addedAt) VALUES (?, 0) RETURNING childId",
          child,
        )
        .toArray();
    });
  };

  it("end, but those the new person made: one the agent made itself, and one nobody is named for, end too", async () => {
    await world();
    const id = await make("deployer");
    await give(id, {
      mine: ACCOUNTS.person,
      rotated: id,
      unnamed: null,
      ends: ACCOUNTS.stranger,
    });
    // The same person again: none does.
    expect(await adopt(id, "stranger")).toEqual([]);
    expect(await live(id)).toHaveLength(5);
    expect(await adopt(id, "person")).toEqual([
      "ends",
      "first",
      "rotated",
      "unnamed",
    ]);
    expect(await live(id)).toEqual(["mine"]);
    // Asked again, nothing changes.
    expect(await adopt(id, "person")).toEqual([]);
  });

  it("end for the agents below it too, on tokens their lead made, and whoever it answered to hears once", async () => {
    await world();
    const lead = await make("lead");
    const helper = await make("helper");
    await under(helper, lead);
    await give(helper, { given: lead, mine: ACCOUNTS.person });
    await adopt(lead, "person");
    await settle(lead, 16);
    expect(await live(helper)).toEqual(["mine"]);
    await sayNow(lead);
    const titles = (
      await sentTo(env.InboxDomain, "i" + String(ACCOUNTS.stranger))
    )
      .map((s) => s.body)
      .filter((b) => field(b, "subject", "type") === "AccountNotice")
      .map((b) => field(b, "subject", "title"));
    expect(titles).toEqual([
      expect.stringMatching(
        /This token of octo-org\/lead's has ended: first, and so has any token of the agents below octo-org\/lead that mona didn't make\. octo-org\/lead answers to mona now/,
      ),
    ]);
  });

  it("comes with one line that names every agent below that stopped, and one more for those that answer late (githost#847)", async () => {
    await world();
    const lead = await make("lead");
    /** Below `above`, its maker first, with a session on the stranger's Claude sign-in in `state`. */
    const below = async (
      name: string,
      above: readonly number[],
      state: "running" | "asleep" | undefined,
    ): Promise<number> => {
      const id = await make(name);
      const [maker = lead] = above;
      await under(id, maker);
      await runInDurableObject(agentStub(id), (_i, s) => {
        const { sql } = s.storage;
        const at = Date.now();
        sql.exec(
          "UPDATE AgentTree SET chain = ? WHERE accountId = ?",
          JSON.stringify([...above, ACCOUNTS.stranger]),
          id,
        );
        if (state === undefined) return;
        SessionSql.setRemoteControl(sql, id, { by: ACCOUNTS.stranger, at });
        SessionSql.insert(
          sql,
          {
            accountId: id,
            id: "s-1",
            runner: "r1",
            runnerOwnerId: ACCOUNTS.org,
            startedBy: ACCOUNTS.stranger,
            goal: null,
            message: null,
            renews: null,
            resumes: null,
            metered: false,
            place: "githost",
          },
          at,
        );
        SessionSql.move(sql, { accountId: id, id: "s-1" }, state, at, {});
      });
      return id;
    };
    const helper = await below("helper", [lead], "running");
    const asleep = await below("asleep", [lead], "asleep");
    const idle = await below("idle", [lead], undefined);
    const deep = await below("deep", [helper, lead], "running");
    // Those about this one: an agent of an earlier test may still have its own to send.
    const titles = async () =>
      (await sentTo(env.InboxDomain, "i" + String(ACCOUNTS.stranger)))
        .map((s) => s.body)
        .filter((b) => String(field(b, "event")).split(":")[1] === String(lead))
        .map((b) => field(b, "subject", "title"));

    await adopt(lead, "person");
    // A level at a time, each from its own queue.
    for (const id of [lead, helper, asleep, idle, deep]) await settle(id, 16);
    expect(await titles(), "it waits for those below").toEqual([]);
    await sayNow(lead);
    const [first, ...more] = await titles();
    expect(more).toEqual([]);
    // What stopped comes first.
    expect(first).toContain(
      "mona took over octo-org/lead. These agents below octo-org/lead stopped too: octo-org/helper and octo-org/deep. Remote Control is off for these agents below octo-org/lead, which don't run on your Claude sign-in anymore: octo-org/helper, octo-org/asleep, and octo-org/deep. This token",
    );
    expect(first).not.toContain("octo-org/idle");

    // One whose word came after that: a line of its own, once, however often it's said.
    const late = async (id: number, login: string) => {
      const said = await agentStub(lead).fetch("https://auth/tree/below", {
        method: "POST",
        headers: {
          Authorization:
            "Bearer " + (await serviceSeal("auth", "tree", { for: id })),
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          to: ACCOUNTS.stranger,
          login,
          stopped: true,
          remote: false,
          at: 5,
        }),
      });
      expect(said.status, await said.text()).toBe(204);
    };
    await late(idle, "octo-org/idle");
    await late(idle, "octo-org/idle");
    await sayNow(lead);
    expect((await titles()).slice(1)).toEqual([
      "Somebody took over octo-org/lead. This agent below octo-org/lead stopped too: octo-org/idle",
    ]);

    // One that comes while another's line is on its way is told of next, though its id is the lower.
    const inbox = env.InboxDomain.getByName("i" + String(ACCOUNTS.stranger));
    await runInDurableObject(inbox, async (_i, state) => {
      await state.storage.put("slowMs", 500);
    });
    await late(deep, "octo-org/deep");
    const saying = sayNow(lead);
    await expect.poll(async () => (await titles()).length).toBe(3);
    await late(helper, "octo-org/helper");
    await saying;
    await runInDurableObject(inbox, async (_i, state) => {
      await state.storage.delete("slowMs");
    });
    await sayNow(lead);
    expect((await titles()).slice(2)).toEqual([
      "Somebody took over octo-org/lead. This agent below octo-org/lead stopped too: octo-org/deep",
      "Somebody took over octo-org/lead. This agent below octo-org/lead stopped too: octo-org/helper",
    ]);

    // An Inbox that refuses for good is never told, and nothing's kept for it.
    await runInDurableObject(inbox, async (_i, state) => {
      await state.storage.put("answers:POST /deliver", [
        { status: 403, body: { type: "forbidden", message: "No" } },
      ]);
    });
    await late(helper, "octo-org/helper");
    await sayNow(lead);
    expect(
      await runInDurableObject(agentStub(lead), (_i, state) =>
        state.storage.sql.exec("SELECT agentId FROM StoppedBelow").toArray(),
      ),
    ).toEqual([]);
  });

  it("go on where the same person is at the top, as when the agent above it retires", async () => {
    await world();
    const lead = await make("lead");
    const helper = await make("helper");
    await under(helper, lead);
    await give(helper, { given: lead });
    await rechain(helper, lead, ACCOUNTS.stranger, [ACCOUNTS.stranger]);
    expect(await live(helper)).toEqual(["first", "given"]);
  });

  it("ends its session in a Claude Code window of somebody else's, and lets it start again with no token", async () => {
    await world();
    const id = await make("deployer");
    await runInDurableObject(agentStub(id), (_i, state) => {
      const { sql } = state.storage;
      const now = Date.now();
      const ref = { accountId: id, id: "s-1" };
      SessionSql.insert(
        sql,
        {
          ...ref,
          runner: Machine.runnerOf("m-1"),
          runnerOwnerId: ACCOUNTS.org,
          startedBy: ACCOUNTS.stranger,
          goal: null,
          message: null,
          renews: null,
          resumes: null,
          metered: false,
          place: "computer",
        },
        now,
      );
      MachineSql.upsertSessionMachine(
        sql,
        id,
        {
          session: "s-1",
          machineId: "m-1",
          name: "their desk",
          called: null,
          transcripts: "unasked",
          askedId: ACCOUNTS.stranger,
        },
        false,
      );
      SessionSql.move(sql, ref, "running", now, {});
      // Its window went quiet: it may still take what comes.
      SessionSql.move(sql, ref, "asleep", now + 1, {});
    });
    await adopt(id, "person");
    expect(await live(id)).toEqual([]);
    const told = await runInDurableObject(agentStub(id), (_i, state) =>
      state.storage.sql
        .exec<{ payload: string }>(
          "SELECT payload FROM actor_queue WHERE type = 'session/asleep'",
        )
        .toArray()
        .map((r): unknown => JSON.parse(r.payload)),
    );
    expect(told).toEqual([
      expect.objectContaining({ session: "s-1", ended: true }),
    ]);
    await settle(id, 16);
    expect(
      await runInDurableObject(
        agentStub(id),
        (_i, state) =>
          SessionSql.select(state.storage.sql, { accountId: id, id: "s-1" })
            ?.state,
      ),
    ).toBe("ended");
    expect(
      (await sentTo(env.InboxDomain, "i" + String(ACCOUNTS.stranger)))
        .map((s) => field(s.body, "subject", "title"))
        .filter((title) => typeof title === "string"),
    ).toContainEqual(
      expect.stringContaining(
        "octo-org/deployer's session in Claude Code on their desk has ended. This token",
      ),
    );
    // A start needs none: a session a runner has gets its own credential.
    await runInDurableObject(stubOf("org"), (_i, state) => {
      AuditSql.act(state.storage, { actor: NOBODY, now: Date.now() }, () => {
        RunnerSql.insert(state.storage.sql, {
          accountId: ACCOUNTS.org,
          id: "desk",
          name: "desk",
          kind: "local",
          capacity: 4,
          hash: crypto.randomUUID(),
          agentId: null,
          createdBy: ACCOUNTS.person,
          createdAt: Date.now(),
          revokedAt: null,
          revokedBy: null,
        });
      });
    });
    const started = await call(agentStub(id), "person", "POST", "/session", {
      runner: "desk",
      goal: null,
      message: null,
      fresh: false,
      resume: false,
    });
    expect(started.status, JSON.stringify(started.body)).toBe(202);
  });
});

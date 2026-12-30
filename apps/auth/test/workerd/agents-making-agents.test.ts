// Agents that make agents, end to end in workerd: POST /agents at the owner's Account, asked with the
// making agent's own credentials as auth verifies them (a full token, its session's, a fine-grained
// one), down to the child's own Account and back up (a revoke, a half-made creation, a budget).
import { reads } from "@githost/directory/d1";
import {
  env,
  runDurableObjectAlarm,
  runInDurableObject,
} from "cloudflare:test";
import * as AuditSql from "@githost/lib/audit-sql";
import { describe, expect, it, onTestFinished, vi } from "vitest";
import * as Account from "../../src/account/account.ts";
import { AccountDomain } from "../../src/account/account-domain.ts";
import * as AgentsActor from "../../src/agents/agents-actor.ts";
import * as AgentsSql from "../../src/agents/agents-sql.ts";
import type * as Agents from "../../src/agents/agents.ts";
import * as BudgetMoneyOps from "../../src/budget/budget-money-ops.ts";
import * as Ledger from "../../src/budget/ledger.ts";
import * as LedgerSql from "../../src/budget/ledger-sql.ts";
import * as SessionSql from "../../src/session/session-sql.ts";
import * as TreeOps from "../../src/tree/tree-ops.ts";
import * as TreeSql from "../../src/tree/tree-sql.ts";
import { AGENTS_FIXTURES } from "../fixtures/agents.ts";
import { ACCOUNTS } from "../fixtures/fixture.ts";
import { expectWithin, spentBy } from "./rows-spent.ts";
import { countRowsAt, expectWithinRoute } from "./rows-at.ts";
import {
  construct,
  makeWorld,
  ownsRepos,
  principalSeal,
  runnerSeal,
  sentTo,
  serviceSeal,
  setMembers,
  stubOf,
} from "./replay.ts";

const stub = (id: number) =>
  env.AccountDomain.getByName(Account.objectName({ accountId: id }));

function field(value: unknown, ...path: string[]): unknown {
  let at: unknown = value;
  for (const key of path) at = Reflect.get(Object(at), key);
  return at;
}

interface Answer {
  readonly status: number;
  readonly body: unknown;
}

async function send(
  id: number,
  bearer: string,
  method: string,
  path: string,
  body: unknown = null,
): Promise<Answer> {
  const response = await stub(id).fetch("https://auth" + path, {
    method,
    headers: {
      Authorization: "Bearer " + bearer,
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

function within<R>(
  id: number,
  run: (context: Account.Context) => R,
): Promise<R> {
  return runInDurableObject(stub(id), (instance) => {
    if (!(instance instanceof AccountDomain)) throw new Error("not an Account");
    const context = instance.initContext(
      reads(env.directory),
      reads(env.signin),
    );
    if (context === undefined) throw new Error("not constructed");
    return run(context);
  });
}

interface Agent {
  readonly id: number;
  readonly token: string;
}

function madeOf(answer: Answer): Agent {
  expect([answer.status, field(answer.body, "message")]).toEqual([
    201,
    undefined,
  ]);
  const id = field(answer.body, "agent", "accountId");
  const token = field(answer.body, "token", "token");
  if (typeof id !== "number" || typeof token !== "string")
    throw new Error("no agent");
  return { id, token };
}

/** The seal auth gives for `token` at its own Account. */
async function verified(id: number, token: string): Promise<string> {
  const answer = await send(id, token, "POST", "/verify", {
    aud: ["repo", "auth"],
    rid: "t",
    meter: null,
  });
  const seal = field(answer.body, "seal");
  if (typeof seal !== "string")
    throw new Error("not verified: " + JSON.stringify(answer));
  return seal;
}

/** The token of a session agent `id` works in, on the person's runner. */
async function sessionTokenOf(id: number): Promise<string> {
  await within(id, (c) => {
    SessionSql.insert(
      c.sql,
      {
        accountId: id,
        id: "s1",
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
      Date.now(),
    );
    c.sql.exec("UPDATE Session SET state = 'running' WHERE id = 's1'");
  });
  const minted = await send(
    id,
    await runnerSeal("r1", "person"),
    "GET",
    "/session/token?session=s1",
  );
  const token = field(minted.body, "token");
  if (typeof token !== "string")
    throw new Error("no session token: " + JSON.stringify(minted));
  return token;
}

/** A fine-grained token its person makes for `agent`, which only reads. */
async function limitedTokenOf(agent: Agent): Promise<string> {
  const fine = await send(
    agent.id,
    await principalSeal("person", "session"),
    "POST",
    "/tokens",
    {
      name: "ci",
      full: false,
      agentsOrg: null,
      permissions: { contents: "read" },
      repositories: "all",
      refs: null,
      paths: null,
      expires: { kind: "default" },
    },
  );
  const token = field(fine.body, "token");
  if (typeof token !== "string") throw new Error(JSON.stringify(fine));
  return token;
}

const body = (
  name: string,
  budget: number | null = null,
): Agents.CreateBody => ({
  name,
  displayName: null,
  budget,
  given: null,
  models: null,
  effort: null,
  mayStart: true,
  secrets: [],
});

/** The person makes an agent. */
const lead = async (
  budget: number | null = null,
  limits: Partial<Agents.CreateBody> = {},
): Promise<Agent> =>
  madeOf(
    await send(
      ACCOUNTS.person,
      await principalSeal("person", "session"),
      "POST",
      "/agents",
      { ...body("lead", budget), ...limits },
    ),
  );

/** `maker` makes an agent at `owner`, on its full token. */
const makes = async (
  maker: Agent,
  asked: Agents.CreateBody,
  owner: number = ACCOUNTS.person,
): Promise<Answer> =>
  await send(
    owner,
    await verified(maker.id, maker.token),
    "POST",
    "/agents",
    asked,
  );

const world = () => makeWorld(AGENTS_FIXTURES.create);

describe("an agent makes an agent", () => {
  it("on its full token: its owner's, under it, on the models and effort it gave", async () => {
    await world();
    const maker = await lead();
    const answer = await makes(maker, body("worker"));
    const worker = madeOf(answer);
    expect(answer.body).toMatchObject({
      agent: { login: "mona/worker", ownerId: ACCOUNTS.person },
      chain: [maker.id, ACCOUNTS.person],
    });
    expect(
      await within(worker.id, (c) => ({
        tree: AgentsSql.selectTree(c.sql, worker.id),
        standing: AgentsSql.selectStanding(c.sql, worker.id),
      })),
    ).toEqual({
      tree: { creatorId: maker.id, chain: [maker.id, ACCOUNTS.person] },
      standing: { version: 0, mayStart: true, models: null, effort: null },
    });
    // Its own token works, and it can make one below it.
    const third = await makes(worker, body("helper"));
    expect(field(third.body, "chain")).toEqual([
      worker.id,
      maker.id,
      ACCOUNTS.person,
    ]);
  });

  it("is told to its home with what it's given there: at most what its maker has, and all of it where nothing's named", async () => {
    await world();
    const maker = await lead();
    await ownsRepos("person", [501, 502]);
    const firstOf = async (id: number): Promise<unknown[]> => {
      await runDurableObjectAlarm(stub(id));
      return (await sentTo(env.TenantDomain, "t" + String(ACCOUNTS.person)))
        .filter((c) => c.path === "/replication/deliver")
        .flatMap((c) => [field(c.body, "events")].flat())
        .filter(
          (e) =>
            field(e, "type") === "account/standing" &&
            field(e, "accountId") === id &&
            field(e, "version") === 0,
        )
        .slice(0, 1);
    };
    const all = madeOf(await makes(maker, body("worker")));
    expect(await firstOf(all.id)).toMatchObject([
      { state: "live", version: 0, given: { role: "admin", repos: "all" } },
    ]);
    const given = { role: "read", repos: [501] } as const;
    const some = madeOf(await makes(maker, { ...body("reader"), given }));
    expect(await firstOf(some.id)).toMatchObject([{ given }]);
    // A person's own agent is given its roles by each repository's owner instead.
    expect(await firstOf(maker.id)).toMatchObject([{ given: null }]);
  });

  it("on its session's token, as a lead on a runner does", async () => {
    await world();
    const maker = await lead();
    const token = await sessionTokenOf(maker.id);
    madeOf(await makes({ id: maker.id, token }, body("worker")));
  });

  it("turned or given a budget by the one above, never on that one's limited token", async () => {
    await world();
    const maker = await lead(10);
    const worker = madeOf(await makes(maker, body("worker", 1)));
    const seal = await verified(maker.id, maker.token);
    const narrow = await verified(maker.id, await limitedTokenOf(maker));
    for (const [path, asked] of [
      ["/starts", { mayStart: false }],
      ["/budget", { budget: 2_000_000, was: 1_000_000 }],
      ["/budget", { budget: null, was: 1_000_000 }],
    ] as const) {
      const refused = await send(worker.id, narrow, "PUT", path, asked);
      expect([refused.status, field(refused.body, "message")]).toEqual([
        403,
        "A fine-grained token can't manage an account: use a full-access token or sign in",
      ]);
    }
    expect(
      await within(worker.id, (c) =>
        AgentsSql.selectStanding(c.sql, worker.id),
      ),
    ).toMatchObject({ mayStart: true });
    const on = (path: string, asked: unknown) =>
      send(worker.id, seal, "PUT", path, asked);
    expect((await on("/starts", { mayStart: false })).status).toBe(200);
    expect(
      (await on("/budget", { budget: 2_000_000, was: 1_000_000 })).status,
    ).toBe(200);
  });

  it("said what it's for on a full token of its own, never a limited one", async () => {
    await world();
    const agent = await lead();
    const bio = async (seal: string): Promise<number> =>
      (await send(agent.id, seal, "PATCH", "/", { bio: "Keeps the books" }))
        .status;
    expect(
      await bio(await verified(agent.id, await limitedTokenOf(agent))),
    ).toBe(403);
    expect(await bio(await principalSeal("person", "fine-grained"))).toBe(403);
    expect(await bio(await verified(agent.id, agent.token))).toBe(200);
  });

  it("said what it's for without a key in it, which anybody could read", async () => {
    await world();
    const agent = await lead();
    const queue: unknown[] = [];
    const spy = vi
      .spyOn(env.CredentialLeakedQueue, "sendBatch")
      .mockImplementation(async (messages) => {
        queue.push(...[...messages].map((m) => m.body));
        return { metadata: { metrics: { backlogCount: 0, backlogBytes: 0 } } };
      });
    onTestFinished(() => spy.mockRestore());
    const seal = await verified(agent.id, agent.token);
    const say = (bio: string) => send(agent.id, seal, "PATCH", "/", { bio });
    expect((await say("Keeps the books")).status).toBe(200);
    // Made up, both.
    const theirs = "sk_live_" + "4eC39HqLyjWDarjtT1zdp7dc";
    const ours = "ghp_" + "Ab3".repeat(14) + "x.1.77";
    const stripe = await say("Pays with " + theirs);
    expect(stripe.status).toBe(422);
    expect(field(stripe.body, "message")).toContain(
      "refused this bio, and none of it was kept: it holds a key: Stripe API Key in its text line 1",
    );
    expect(JSON.stringify(stripe.body)).not.toContain(theirs);
    expect(queue).toEqual([]);
    expect((await say("Signs in with " + ours)).status).toBe(422);
    expect(queue).toMatchObject([
      {
        kind: "credential-leaked",
        accountId: 77,
        where: "in a bio on githost",
      },
    ]);
    expect(
      await within(agent.id, (c) =>
        c.sql.exec("SELECT bio FROM Account").toArray(),
      ),
    ).toEqual([{ bio: "Keeps the books" }]);
  });

  it("not on a fine-grained token, nor for another owner", async () => {
    await world();
    const maker = await lead();
    const token = await limitedTokenOf(maker);
    const narrow = await makes({ id: maker.id, token }, body("a"));
    expect(narrow.status).toBe(403);

    for (const other of ["org", "stranger"] as const) {
      expect((await construct(other)).status).toBe(201);
      const answer = await makes(maker, body("b"), ACCOUNTS[other]);
      expect([answer.status, field(answer.body, "message")]).toEqual([
        403,
        "An agent makes agents for its own owner only",
      ]);
    }
  });

  it("within its own models and effort, or its own where it names none", async () => {
    await world();
    const maker = await lead(null, {
      models: ["claude-sonnet-5-5"],
      effort: "high",
    });
    const wide = await makes(maker, {
      ...body("worker"),
      models: ["claude-opus-5-5"],
    });
    expect(wide.status).toBe(403);
    expect(String(field(wide.body, "message"))).toContain(
      "model: claude-opus-5-5",
    );
    // Refused, it leaves nothing behind: the name is free for its person.
    expect(
      await within(maker.id, (c) => TreeSql.pageChildren(c.sql, 0, 10)),
    ).toEqual([]);
    const worker = madeOf(await makes(maker, body("worker")));
    expect(
      await within(worker.id, (c) =>
        AgentsSql.selectStanding(c.sql, worker.id),
      ),
    ).toMatchObject({ models: ["claude-sonnet-5-5"], effort: "high" });
  });

  it("not while its switch is off; it makes one with it off, and who's above turns it (#530)", async () => {
    await world();
    const maker = await lead();
    const person = await principalSeal("person", "session");
    const turn = async (id: number, seal: string, mayStart: boolean) =>
      (await send(id, seal, "PUT", "/starts", { mayStart })).status;
    expect(await turn(maker.id, person, false)).toBeLessThan(300);
    const none = await makes(maker, body("worker"));
    expect(none.status).toBe(403);
    expect(field(none.body, "message")).toContain("may not start agents");
    expect(field(none.body, "message")).toContain(
      "/api/v3/agents/mona/lead/may_start",
    );
    expect(
      await within(maker.id, (c) => TreeSql.pageChildren(c.sql, 0, 10)),
    ).toEqual([]);
    // Turned back on, it makes one with the switch off: it never gives more than it has.
    expect(await turn(maker.id, person, true)).toBeLessThan(300);
    const worker = madeOf(
      await makes(maker, { ...body("worker"), mayStart: false }),
    );
    expect((await makes(worker, body("helper"))).status).toBe(403);
    // An agent never turns its own; the one above it turns it either way.
    const workerSeal = await verified(worker.id, worker.token);
    const makerSeal = await verified(maker.id, maker.token);
    expect(await turn(worker.id, workerSeal, true)).toBe(403);
    expect(await turn(worker.id, makerSeal, true)).toBeLessThan(300);
    madeOf(await makes(worker, body("helper")));
    // With its own off, the maker may still turn the worker's off, never on.
    expect(await turn(maker.id, person, false)).toBeLessThan(300);
    expect(await turn(worker.id, makerSeal, false)).toBeLessThan(300);
    expect(await turn(worker.id, makerSeal, true)).toBe(403);
    // Its person turns it either way, whatever the maker's switch says.
    expect(await turn(worker.id, person, true)).toBeLessThan(300);
    expect(
      await within(worker.id, (c) =>
        AgentsSql.selectStanding(c.sql, worker.id),
      ),
    ).toMatchObject({ mayStart: true });
  });

  it("turned by the one above from its session too, and still never its own (#892)", async () => {
    await world();
    const maker = await lead();
    const worker = madeOf(await makes(maker, body("worker")));
    const person = await principalSeal("person", "session");
    const session = await verified(maker.id, await sessionTokenOf(maker.id));
    const turn = async (id: number, seal: string, mayStart: boolean) =>
      (await send(id, seal, "PUT", "/starts", { mayStart })).status;
    expect(await turn(worker.id, session, false)).toBe(200);
    expect((await makes(worker, body("helper"))).status).toBe(403);
    expect(await turn(worker.id, session, true)).toBe(200);
    madeOf(await makes(worker, body("helper")));
    // Never its own, on or off, nor that of one above it.
    expect(await turn(maker.id, session, false)).toBe(403);
    expect(await turn(maker.id, person, false)).toBe(200);
    expect(await turn(maker.id, session, true)).toBe(403);
    const below = await verified(worker.id, await sessionTokenOf(worker.id));
    expect(await turn(maker.id, below, true)).toBe(403);
    // And it gives no more from a session than from its own token.
    expect(await turn(worker.id, session, false)).toBe(200);
    expect(await turn(worker.id, session, true)).toBe(403);
  });

  it("turned on by the one above, only with the models and effort that one has (#734)", async () => {
    await world();
    const maker = await lead();
    const person = await principalSeal("person", "session");
    const worker = madeOf(
      await makes(maker, { ...body("worker"), mayStart: false }),
    );
    // Limited since, it can't turn on one whose models are any.
    const limits = { models: ["claude-sonnet-5-5"], effort: "high" };
    expect(
      (await send(maker.id, person, "PUT", "/starts", limits)).status,
    ).toBe(200);
    const seal = await verified(maker.id, maker.token);
    const past = await send(worker.id, seal, "PUT", "/starts", {
      mayStart: true,
    });
    expect(past.status).toBe(403);
    expect(String(field(past.body, "message"))).toContain("models: any");
    const set = await send(worker.id, seal, "PUT", "/starts", {
      mayStart: true,
      ...limits,
    });
    expect([set.status, set.body]).toEqual([
      200,
      { mayStart: true, ...limits },
    ]);
    // And never past them after, whatever was sent.
    for (const wider of [{ models: null }, { effort: "max" }])
      expect(
        (await send(worker.id, seal, "PUT", "/starts", wider)).status,
      ).toBe(403);
  });

  it("keeps the agents it made when its switch is turned off, to steer and stop, not to start", async () => {
    await world();
    const maker = await lead();
    const worker = madeOf(await makes(maker, body("worker")));
    const seal = await verified(maker.id, maker.token);
    const start = { runner: "r-none", goal: null, message: null };
    const starts = (fresh: boolean) =>
      send(worker.id, seal, "POST", "/session", {
        ...start,
        fresh,
        resume: false,
      });
    // With it, the start goes on to what's wrong with it: no session to renew.
    expect((await starts(true)).status).toBe(404);
    const off = await send(
      maker.id,
      await principalSeal("person", "session"),
      "PUT",
      "/starts",
      { mayStart: false },
    );
    expect(off.status).toBeLessThan(300);
    for (const fresh of [true, false]) {
      const refused = await starts(fresh);
      expect(refused.status).toBe(403);
      expect(field(refused.body, "message")).toContain("may not start agents");
    }
    // Stopping is still its own to do: refused only for there being no session.
    const stop = await send(worker.id, seal, "DELETE", "/session");
    expect(field(stop.body, "type")).toBe("no-session");
    // Its person starts it whatever the maker's switch says.
    const person = await principalSeal("person", "session");
    const renew = { ...start, fresh: true, resume: false };
    expect(
      (await send(worker.id, person, "POST", "/session", renew)).status,
    ).toBe(404);
    expect(
      await within(worker.id, (c) =>
        AgentsSql.selectStanding(c.sql, worker.id),
      ),
    ).toMatchObject({ version: 0, mayStart: true });
  });

  it("revoking it takes everything below it", async () => {
    await world();
    const maker = await lead();
    const worker = madeOf(await makes(maker, body("worker")));
    const helper = madeOf(await makes(worker, body("helper")));
    const revoked = await send(
      maker.id,
      await principalSeal("person", "session"),
      "POST",
      "/revoke",
    );
    expect(revoked.status).toBe(200);
    for (const id of [maker.id, worker.id])
      await runDurableObjectAlarm(stub(id));
    for (const { id, token } of [worker, helper])
      expect(
        (
          await send(id, token, "POST", "/verify", {
            aud: ["repo", "auth"],
            rid: "t",
            meter: null,
          })
        ).status,
      ).toBe(401);
    // Revoked, it makes none, even on a seal signed before.
    const late = await send(
      ACCOUNTS.person,
      await principalSeal("person", "session"),
      "GET",
      "/agents/lead",
    );
    expect(field(late.body, "revoked")).toBe(true);
  });
});

describe("the tree below an agent", () => {
  /** (login's name, depth, children) of each agent in a tree page, and its `next`. */
  const shape = (answer: Answer) => ({
    status: answer.status,
    agents: [field(answer.body, "agents")].flat().map((g) => [
      String(field(g, "key", "login"))
        .split("/")
        .at(-1),
      field(g, "depth"),
      field(g, "children"),
    ]),
    next: field(answer.body, "next"),
  });

  it("is everything it made and they made, nested, bounded and paged; nobody else's", async () => {
    await world();
    const maker = await lead();
    const worker = madeOf(await makes(maker, body("worker")));
    madeOf(await makes(worker, body("helper")));
    const asks = async (who: Agent, q: string) =>
      shape(
        await send(
          ACCOUNTS.person,
          await verified(who.id, who.token),
          "GET",
          "/agents?tree=1&" + q,
        ),
      );
    expect(await asks(maker, "under=" + String(maker.id))).toEqual({
      status: 200,
      agents: [
        ["worker", 1, 1],
        ["helper", 2, 0],
      ],
      next: null,
    });
    // One level: worker, and that it made one more, to look at below it.
    expect(
      (await asks(maker, "under=" + String(maker.id) + "&depth=1")).agents,
    ).toEqual([["worker", 1, 1]]);
    // A page at a time: the cursor goes on where the page ended.
    const first = await asks(maker, "under=" + String(maker.id) + "&limit=1");
    expect(first.agents).toEqual([["worker", 1, 1]]);
    expect(typeof first.next).toBe("string");
    expect(
      (
        await asks(
          maker,
          "under=" +
            String(maker.id) +
            "&limit=1&after=" +
            encodeURIComponent(String(first.next)),
        )
      ).agents,
    ).toEqual([["helper", 2, 0]]);
    // Only those that can work, the revoked counted on the first page (githost#1178); one below a revoked agent stays.
    const revokedAt = (at: number | null) =>
      within(ACCOUNTS.person, (context) =>
        context.sql.exec(
          "UPDATE OwnedAgent SET revokedAt = ? WHERE accountId = ?",
          at,
          worker.id,
        ),
      );
    const active = async (q: string) => {
      const { status, body: page } = await send(
        ACCOUNTS.person,
        await verified(maker.id, maker.token),
        "GET",
        "/agents?tree=1&under=" + String(maker.id) + q,
      );
      return [
        status,
        shape({ status, body: page }).agents,
        field(page, "revoked"),
      ];
    };
    await revokedAt(5);
    expect(await active("&state=active")).toEqual([200, [["helper", 2, 0]], 1]);
    expect((await active(""))[2]).toBeUndefined();
    await revokedAt(null);
    expect((await active("&state=active"))[2]).toBe(0);
    expect((await active("&state=revoked"))[0]).toBe(422);
    // The worker sees what's below it, not what's above or beside it.
    expect((await asks(worker, "under=" + String(worker.id))).agents).toEqual([
      ["helper", 1, 0],
    ]);
    expect((await asks(worker, "under=" + String(maker.id))).status).toBe(403);
    expect((await asks(worker, "")).status).toBe(403);
    // Its person sees it all, from the top.
    const all = await send(
      ACCOUNTS.person,
      await principalSeal("person", "session"),
      "GET",
      "/agents?tree=1",
    );
    // (The world's own agent is there too, at the top.)
    expect(
      shape(all).agents.filter(([n]) =>
        ["lead", "worker", "helper"].includes(String(n)),
      ),
    ).toEqual([
      ["lead", 1, 1],
      ["worker", 2, 1],
      ["helper", 3, 0],
    ]);
    // Its person may start every one of them; an agent, those below it.
    expect(
      [field(all.body, "agents")].flat().map((g) => field(g, "mayStart")),
    ).not.toContain(false);
    const below = await send(
      ACCOUNTS.person,
      await verified(worker.id, worker.token),
      "GET",
      "/agents?tree=1&under=" + String(worker.id),
    );
    expect(
      [field(below.body, "agents")].flat().map((g) => field(g, "mayStart")),
    ).toEqual([true]);
    // Its maker retired and the worker not yet moved up: the worker keeps its place in the tree, never
    // in neither place; its move takes it to the top, and those below it follow a page at a time.
    await within(ACCOUNTS.person, (context) =>
      context.sql.exec(
        "UPDATE OwnedAgent SET retiredAt = 1 WHERE accountId = ?",
        maker.id,
      ),
    );
    const top = async () =>
      shape(
        await send(
          ACCOUNTS.person,
          await principalSeal("person", "session"),
          "GET",
          "/agents?tree=1",
        ),
      ).agents.filter(([n]) =>
        ["lead", "worker", "helper"].includes(String(n)),
      );
    expect(await top()).toEqual([
      ["worker", 2, 1],
      ["helper", 3, 0],
    ]);
    await within(ACCOUNTS.person, (context) => {
      const marked = AgentsSql.markListed(context.sql, worker.id, {
        revoked: false,
        retired: false,
        creatorId: ACCOUNTS.person,
        at: Date.now(),
      });
      if (marked === undefined || marked === false || marked.repath === null)
        throw new Error("expected a move");
      expect(AgentsSql.repathPage(context.sql, marked.repath)).toBe(false);
    });
    expect(await top()).toEqual([
      ["worker", 1, 1],
      ["helper", 2, 0],
    ]);
  });
});

/** How an agent's own budget stands. */
const stateOf = (id: number) =>
  within(id, (c) => Ledger.stateOf(LedgerSql.booksOf(c)));

describe("the budget an agent is made with", () => {
  it("a person gives one from the start; an agent's comes out of its own", async () => {
    await world();
    const maker = await lead(5_000_000);
    expect(await stateOf(maker.id)).toMatchObject({
      budget: 5_000_000,
      spent: 0,
      allotted: 0,
    });
    const worker = madeOf(await makes(maker, body("worker", 2_000_000)));
    expect(await stateOf(worker.id)).toMatchObject({
      budget: 2_000_000,
    });
    expect(await stateOf(maker.id)).toMatchObject({
      budget: 5_000_000,
      allotted: 2_000_000,
    });
    const more = await makes(maker, body("more", 4_000_000));
    expect(more.status).toBe(422);
    expect(String(field(more.body, "message"))).toContain("at most $3.00 now");
  });

  it("with no number, spends from its maker's, which may make it so or not", async () => {
    await world();
    const maker = await lead(5_000_000);
    const worker = madeOf(await makes(maker, body("worker")));
    expect(await stateOf(worker.id)).toMatchObject({ budget: null });
    expect(await stateOf(maker.id)).toMatchObject({
      budget: 5_000_000,
      allotted: 0,
    });
    // And one it makes, from the same one at once.
    const helper = madeOf(await makes(worker, body("helper")));
    for (const { id } of [worker, helper])
      expect(await within(id, (c) => LedgerSql.from(c))).toBe(maker.id);
    // One it gives a share, out of the budget it spends from itself.
    const shared = madeOf(await makes(worker, body("shared", 1_000_000)));
    expect(await stateOf(shared.id)).toMatchObject({ budget: 1_000_000 });
    expect(await stateOf(maker.id)).toMatchObject({ allotted: 1_000_000 });
  });

  it("takes back the share of one that couldn't be made", async () => {
    await world();
    const maker = await lead(5_000_000);
    const id = 1_099_511_799_000;
    await within(maker.id, (c) =>
      c.storage.transactionSync(() => {
        LedgerSql.append(
          c,
          Ledger.moneyEntry({
            id: "open:" + String(id),
            kind: "open",
            at: Date.now(),
            microUsd: -2_000_000,
            agentId: id,
            otherId: id,
            byId: maker.id,
          }),
        );
        BudgetMoneyOps.unshareMaking(c, id, Date.now());
        // Twice, as a retry would: it comes back once.
        BudgetMoneyOps.unshareMaking(c, id, Date.now());
        // And one that never was given any changes nothing.
        BudgetMoneyOps.unshareMaking(c, id + 1, Date.now());
      }),
    );
    expect(await stateOf(maker.id)).toMatchObject({ allotted: 2_000_000 });
    for (let i = 0; i < 4; i++)
      if (!(await runDurableObjectAlarm(stub(maker.id)))) break;
    expect(await stateOf(maker.id)).toMatchObject({
      budget: 5_000_000,
      spent: 0,
      allotted: 0,
    });
  });

  it("a half-made agent is finished with the same budget, allotted once, and refused with another", async () => {
    await world();
    const maker = await lead(5_000_000);
    const worker = madeOf(await makes(maker, body("worker", 2_000_000)));
    const halfMade = (id: number) =>
      runInDurableObject(stubOf("person"), (_instance, state) => {
        state.storage.sql.exec(
          "UPDATE OwnedAgent SET made = 0 WHERE accountId = ?",
          id,
        );
      });
    await halfMade(worker.id);
    for (const budget of [1_000_000, undefined])
      expect((await makes(maker, body("worker", budget))).status).toBe(422);
    // Nor with other limits, however often; the first asking again is what finishes it.
    for (let i = 0; i < 2; i++) {
      const other = await makes(maker, {
        ...body("worker", 2_000_000),
        effort: "low",
      });
      expect(other.status).toBe(422);
      expect(String(field(other.body, "message"))).toContain(
        "ask for the same again",
      );
    }
    const again = madeOf(await makes(maker, body("worker", 2_000_000)));
    expect(again.id).toBe(worker.id);
    expect(await stateOf(maker.id)).toMatchObject({
      allotted: 2_000_000,
    });
    // A person's, too: the budget it was made with is the one asked for.
    await halfMade(maker.id);
    const asPerson = async (budget: number) =>
      await send(
        ACCOUNTS.person,
        await principalSeal("person", "session"),
        "POST",
        "/agents",
        body("lead", budget),
      );
    expect((await asPerson(9_000_000)).status).toBe(422);
    expect((await asPerson(5_000_000)).status).toBe(201);
  });

  it("comes back when it's retired, each agent it made keeping its own, down to the last", async () => {
    await world();
    const maker = await lead(5_000_000);
    const worker = madeOf(await makes(maker, body("worker", 3_000_000)));
    const helper = madeOf(await makes(worker, body("helper", 1_000_000)));
    await within(worker.id, (c) => {
      c.storage.transactionSync(() =>
        LedgerSql.append(c, {
          ...Ledger.moneyEntry({
            id: "call:1",
            kind: "open",
            at: Date.now(),
            microUsd: -500_000,
            agentId: worker.id,
          }),
          kind: "spend",
          session: "s1",
          model: "claude-opus-5-5",
        }),
      );
    });
    const retires = async (agent: Agent) => {
      const answer = await send(
        agent.id,
        await verified(maker.id, maker.token),
        "POST",
        "/retire",
        { reason: null },
      );
      expect(answer.status).toBe(202);
      for (let i = 0; i < 8; i++)
        if (!(await runDurableObjectAlarm(stub(agent.id)))) break;
    };
    await retires(worker);
    // The directory says who made it and that it's gone, and its Inbox passes on what it's sent.
    const row = await env.directory
      .prepare(
        "SELECT maker_id, retired_at IS NOT NULL AS gone FROM agents WHERE id = ?",
      )
      .bind(worker.id)
      .first<{ maker_id: number; gone: number }>();
    expect(row).toEqual({ maker_id: maker.id, gone: 1 });
    expect(
      (await sentTo(env.InboxDomain, "i" + String(worker.id)))
        .map((s) => s.method + " " + s.path)
        .filter((s) => s === "PUT /retired"),
    ).toEqual(["PUT /retired"]);
    // Its tree says who retired it and what it gave back: $3 less its helper's $1 and the $0.50 spent.
    const tree = await send(
      worker.id,
      await verified(maker.id, maker.token),
      "GET",
      "/tree",
    );
    expect(tree.status).toBe(200);
    expect(tree.body).toMatchObject({
      retired: { by: "mona/lead", returned: 1_500_000 },
    });
    // The maker's ledger says it: $1.50 back, and against the row before, the $1.50 gone with the
    // worker: $0.50 it spent, and the dollar its helper still has.
    const page = await send(
      maker.id,
      await verified(maker.id, maker.token),
      "GET",
      "/budget",
    );
    expect(page.status).toBe(200);
    expect(page.body).toMatchObject({
      ledger: [
        {
          kind: "returned",
          amount: 1_500_000,
          spent: 1_500_000,
          before: { spent: 0, allotted: 3_000_000 },
        },
        { kind: "allot", before: { allotted: 0 } },
        { kind: "set", amount: 5_000_000, before: null },
      ],
    });
    // $1.50 came back, and the helper, the lead's now, has its dollar.
    expect(await stateOf(maker.id)).toMatchObject({
      budget: 5_000_000,
      spent: 1_500_000,
      allotted: 0,
    });
    expect(
      await within(helper.id, (c) => ({
        creatorId: AgentsSql.selectTree(c.sql, helper.id)?.creatorId,
        budget: Ledger.stateOf(LedgerSql.booksOf(c)).budget,
      })),
    ).toEqual({ creatorId: maker.id, budget: 1_000_000 });
    await retires(helper);
    // The helper's dollar comes back to the lead's budget, where it began.
    expect(await stateOf(maker.id)).toMatchObject({
      budget: 5_000_000,
      spent: 500_000,
      allotted: 0,
    });
    expect(
      await within(
        maker.id,
        (c) =>
          Ledger.linesOf(LedgerSql.booksOf(c)).filter(
            (e) => e.kind === "returned",
          ).length,
      ),
    ).toBe(2);
  });
});

describe("handing an agent on", () => {
  /** Run every object's queue until none has work due. */
  const settle = async (all: readonly Agent[]): Promise<void> => {
    for (let i = 0; i < 16; i++) {
      let ran = false;
      for (const { id } of all) {
        const due = await within(
          id,
          (c) =>
            c.sql
              .exec<{ n: number }>(
                "SELECT count(*) AS n FROM actor_queue WHERE scheduled <= ?",
                Date.now(),
              )
              .one().n,
        );
        // A telling of spend waits its minutes: not work to settle.
        if (due > 0) ran = (await runDurableObjectAlarm(stub(id))) || ran;
      }
      if (!ran) return;
    }
    throw new Error("never settled");
  };
  const treeOf = (id: number) =>
    within(id, (c) => AgentsSql.selectTree(c.sql, id));
  const childrenOf = (id: number) =>
    within(id, (c) => TreeSql.pageChildren(c.sql, 0, 100));
  const budgetOf = async (id: number) => {
    const { budget, spent, allotted } = await stateOf(id);
    return { budget, spent, allotted };
  };
  const reassign = async (by: Agent, child: Agent | number, to: number) =>
    await send(
      by.id,
      await verified(by.id, by.token),
      "POST",
      "/tree/children/" +
        String(typeof child === "number" ? child : child.id) +
        "/reassign",
      { to },
    );

  it("lets a person hand one of the agents they made to another of theirs, each keeping its own budget", async () => {
    await world();
    const seal = await principalSeal("person", "session");
    const make = async (name: string, budget: number) =>
      madeOf(
        await send(
          ACCOUNTS.person,
          seal,
          "POST",
          "/agents",
          body(name, budget),
        ),
      );
    const lead = await make("lead", 5_000_000);
    const moved = await make("moved", 2_000_000);
    const handed = await send(
      ACCOUNTS.person,
      seal,
      "POST",
      "/tree/children/" + String(moved.id) + "/reassign",
      { to: lead.id },
    );
    expect(handed).toEqual({
      status: 202,
      body: { agent: moved.id, to: lead.id },
    });
    // The move is the person's to run: their object's queue, then the agents'.
    await settle([{ ...lead, id: ACCOUNTS.person }, lead, moved]);
    expect(await treeOf(moved.id)).toEqual({
      creatorId: lead.id,
      chain: [lead.id, ACCOUNTS.person],
    });
    expect(await childrenOf(lead.id)).toEqual([moved.id]);
    // The moved agent's budget is its own still, and the lead's too.
    expect(await budgetOf(moved.id)).toEqual({
      budget: 2_000_000,
      spent: 0,
      allotted: 0,
    });
    expect(await budgetOf(lead.id)).toEqual({
      budget: 5_000_000,
      spent: 0,
      allotted: 0,
    });
  });

  it("moves a report under another, its budget with it, nobody's having more or less left", async () => {
    await world();
    const lead = madeOf(
      await send(
        ACCOUNTS.person,
        await principalSeal("person", "session"),
        "POST",
        "/agents",
        body("lead", 5_000_000),
      ),
    );
    const worker = madeOf(await makes(lead, body("worker", 1_000_000)));
    const second = madeOf(await makes(lead, body("second", 2_000_000)));
    const all = [lead, worker, second];
    const first = await reassign(lead, worker, second.id);
    expect(first).toEqual({
      status: 202,
      body: { agent: worker.id, to: second.id },
    });
    // Asked again while it moves, the same answer, and nothing taken twice.
    expect(await reassign(lead, worker, second.id)).toEqual(first);
    await settle(all);
    expect(await treeOf(worker.id)).toEqual({
      creatorId: second.id,
      chain: [second.id, lead.id, ACCOUNTS.person],
    });
    expect(await childrenOf(lead.id)).toEqual([second.id]);
    // Its owner still holds it as its own, made and not revoked, so what it may do reads for its person and a
    // container start finds its secrets at the owner (start-secrets-ops.ts selectOwned; githost#712).
    expect(
      await within(ACCOUNTS.person, (c) => {
        const owned = AgentsSql.selectOwned(c.sql, worker.id);
        return { made: owned?.made, revokedAt: owned?.revokedAt };
      }),
    ).toEqual({ made: true, revokedAt: null });
    const starts = await send(
      worker.id,
      await principalSeal("person", "session"),
      "GET",
      "/starts",
    );
    expect(starts.status, JSON.stringify(starts.body)).toBe(200);
    expect(await childrenOf(second.id)).toEqual([worker.id]);
    expect(await budgetOf(worker.id)).toEqual({
      budget: 1_000_000,
      spent: 0,
      allotted: 0,
    });
    // The dollar went with the worker: the lead has $2 left as before, and the second its own $2.
    expect(await budgetOf(lead.id)).toEqual({
      budget: 5_000_000,
      spent: 1_000_000,
      allotted: 2_000_000,
    });
    expect(await budgetOf(second.id)).toEqual({
      budget: 2_000_000,
      spent: 0,
      allotted: 0,
    });
    // The second answers for it now: the lead no longer hands it on.
    expect((await reassign(lead, worker, second.id)).status).toBe(404);
  });

  it("the owner's list follows a moved agent's creator, handed on and taken back", async () => {
    await world();
    const lead = madeOf(
      await send(
        ACCOUNTS.person,
        await principalSeal("person", "session"),
        "POST",
        "/agents",
        body("lead", 5_000_000),
      ),
    );
    const worker = madeOf(await makes(lead, body("worker", 1_000_000)));
    const second = madeOf(await makes(lead, body("second", 2_000_000)));
    const all = [lead, worker, second];
    const below = async (who: Agent) =>
      (
        await send(
          ACCOUNTS.person,
          await verified(who.id, who.token),
          "GET",
          "/agents?tree=1&under=" + String(worker.id),
        )
      ).status;
    const creatorAtOwner = () =>
      within(
        ACCOUNTS.person,
        (c) => AgentsSql.selectOwned(c.sql, worker.id)?.creatorId,
      );
    expect([await below(lead), await below(second)]).toEqual([200, 403]);
    // Handed to the second, it's the second's to look below too; the lead still leads them both.
    expect((await reassign(lead, worker, second.id)).status).toBe(202);
    await settle(all);
    expect(await creatorAtOwner()).toBe(second.id);
    expect([await below(lead), await below(second)]).toEqual([200, 200]);
    // Taken back by its person, it's below neither agent any more.
    const adopted = await send(
      worker.id,
      await principalSeal("person", "session"),
      "PUT",
      "/creator",
      { creatorId: ACCOUNTS.person },
    );
    expect(adopted.status).toBe(200);
    await settle(all);
    expect(await creatorAtOwner()).toBe(ACCOUNTS.person);
    expect([await below(lead), await below(second)]).toEqual([403, 403]);
  });

  it("reads spend in bulk at the owner as at each agent, after a reassign and after an adopt (program #389)", async () => {
    await world();
    const person = await principalSeal("person", "session");
    const lead = madeOf(
      await send(
        ACCOUNTS.person,
        person,
        "POST",
        "/agents",
        body("lead", 5_000_000),
      ),
    );
    const worker = madeOf(await makes(lead, body("worker", 1_000_000)));
    // The second is the worker's peer, not above it: only its creator reads it.
    const second = madeOf(await makes(lead, body("second", 2_000_000)));
    const all = [lead, worker, second];
    const ids = all.map((a) => a.id);
    // Which of the three each viewer may read: asked at the owner at once, and at each agent in turn.
    const readers = async (seal: string) => {
      const bulk = await send(
        ACCOUNTS.person,
        seal,
        "GET",
        "/budget/readers?ids=" + ids.join(","),
      );
      const oneByOne: number[] = [];
      for (const id of ids)
        if (
          field(
            (await send(id, seal, "GET", "/budget/reader")).body,
            "reader",
          ) === true
        )
          oneByOne.push(id);
      expect(field(bulk.body, "readers")).toEqual(oneByOne);
      return oneByOne;
    };
    const seen = async () => ({
      person: await readers(person),
      lead: await readers(await verified(lead.id, lead.token)),
      second: await readers(await verified(second.id, second.token)),
    });
    expect(await seen()).toEqual({
      person: ids,
      lead: ids,
      second: [second.id],
    });
    // Handed to the second, the worker is the second's to read too; the lead still leads them both.
    expect((await reassign(lead, worker, second.id)).status).toBe(202);
    await settle(all);
    expect(await seen()).toEqual({
      person: ids,
      lead: ids,
      second: [worker.id, second.id],
    });
    // Taken back by its person, it's below neither agent any more: no agent reads beyond its own
    // chain (githost#530).
    const adopted = await send(worker.id, person, "PUT", "/creator", {
      creatorId: ACCOUNTS.person,
    });
    expect(adopted.status).toBe(200);
    await settle(all);
    expect(await seen()).toEqual({
      person: ids,
      lead: [lead.id, second.id],
      second: [second.id],
    });
  });

  it("reads a page of readers at the owner within its rows: one agent, and a hundred eight deep", async () => {
    await world();
    const person = await principalSeal("person", "session");
    // A hundred agents, each with a chain as long as a claim carries (MAX_CLAIMS_CHAIN, 8): below
    // seven agents they share, and below seven of their own each, the most a reader's walk reads.
    const first = 1_073_900_000;
    const made = (id: number, creatorId: number) =>
      within(ACCOUNTS.person, (context) => {
        context.sql.exec(
          "INSERT INTO OwnedAgent (accountId, name, nameLc, displayName, creatorId, createdAt, made, path) " +
            "VALUES (?, ?, ?, ?, ?, 0, 1, ?)",
          id,
          "deep" + String(id - first),
          "deep" + String(id - first),
          "deep" + String(id - first),
          creatorId,
          id.toString(16).padStart(16, "0"),
        );
      });
    const shared = Array.from({ length: 100 }, (_, i) => first + 7 + i);
    for (let i = 0; i < 7; i++)
      await made(first + i, i === 0 ? ACCOUNTS.person : first + i - 1);
    for (const id of shared) await made(id, first + 6);
    const apart = Array.from(
      { length: 100 },
      (_, i) => first + 1_000 + i * 8 + 7,
    );
    for (const leaf of apart)
      for (let i = 7; i >= 0; i--)
        await made(leaf - i, i === 7 ? ACCOUNTS.person : leaf - i - 1);
    const read: number[] = [];
    for (const ids of [shared.slice(0, 1), shared, apart]) {
      const count = await countRowsAt("person");
      const answer = await send(
        ACCOUNTS.person,
        person,
        "GET",
        "/budget/readers?ids=" + ids.join(","),
      );
      expect(answer.status).toBe(200);
      expect(field(answer.body, "readers")).toEqual(ids);
      const rows = count();
      expectWithinRoute("GET /budget/readers", rows, ids.length);
      read.push(rows.read);
    }
    // Agents above many are read once.
    expect(read[1]).toBeLessThan(read[2] ?? 0);
    // Asked together, agents above others asked too, each chain is what it is asked alone.
    const mixed = [
      first,
      first + 3,
      first + 6,
      shared[0] ?? 0,
      apart[0] ?? 0,
      (apart[0] ?? 0) - 4,
    ];
    await within(ACCOUNTS.person, (context) => {
      const together = AgentsSql.selectChains(context.sql, mixed);
      for (const id of mixed)
        expect(together.get(id), String(id)).toEqual(
          AgentsSql.selectChains(context.sql, [id]).get(id),
        );
      expect(together.get(shared[0] ?? 0)).toEqual([
        first + 6,
        first + 5,
        first + 4,
        first + 3,
        first + 2,
        first + 1,
        first,
        ACCOUNTS.person,
      ]);
    });
  });

  it("hands one with a budget to one with none: each goes on from its own (#105)", async () => {
    await world();
    const lead = madeOf(
      await send(
        ACCOUNTS.person,
        await principalSeal("person", "session"),
        "POST",
        "/agents",
        body("lead", 5_000_000),
      ),
    );
    const worker = madeOf(await makes(lead, body("worker", 1_000_000)));
    // One with no budget, which the lead didn't make: its person's, handed by them to the lead.
    const person = await principalSeal("person", "session");
    const second = madeOf(
      await send(ACCOUNTS.person, person, "POST", "/agents", body("second")),
    );
    const handed = await send(
      ACCOUNTS.person,
      person,
      "POST",
      "/tree/children/" + String(second.id) + "/reassign",
      { to: lead.id },
    );
    expect(handed.status).toBe(202);
    await settle([{ ...lead, id: ACCOUNTS.person }, lead, worker, second]);
    // With none of its own, the second spends from its new maker's.
    expect(await within(second.id, (c) => LedgerSql.from(c))).toBe(lead.id);
    const moved = await reassign(lead, worker, second.id);
    expect(moved.status).toBe(202);
    await settle([lead, worker, second]);
    expect(await budgetOf(worker.id)).toMatchObject({ budget: 1_000_000 });
    expect(await within(worker.id, (c) => LedgerSql.from(c))).toBe(worker.id);
    expect(await within(second.id, (c) => LedgerSql.from(c))).toBe(lead.id);
  });

  it("refuses what isn't its to hand, the same agent, and a chain too deep", async () => {
    await world();
    const lead = madeOf(
      await send(
        ACCOUNTS.person,
        await principalSeal("person", "session"),
        "POST",
        "/agents",
        body("lead", 5_000_000),
      ),
    );
    const worker = madeOf(await makes(lead, body("worker", 1_000_000)));
    const second = madeOf(await makes(lead, body("second", 2_000_000)));
    const helper = madeOf(await makes(second, body("helper", 500_000)));
    const status = async (answer: Promise<Answer>) => {
      const a = await answer;
      return [a.status, field(a.body, "type")];
    };
    expect(await status(reassign(lead, helper, second.id))).toEqual([
      404,
      "not-found",
    ]);
    expect(await status(reassign(lead, worker, helper.id))).toEqual([
      422,
      "invalid",
    ]);
    expect(await status(reassign(lead, worker, worker.id))).toEqual([
      422,
      "invalid",
    ]);
    // Another agent may not hand the lead's on.
    expect(
      (
        await send(
          lead.id,
          await verified(second.id, second.token),
          "POST",
          "/tree/children/" + String(worker.id) + "/reassign",
          { to: second.id },
        )
      ).status,
    ).toBe(403);
    await within(lead.id, (c) =>
      AgentsSql.rechain(
        c.sql,
        lead.id,
        ACCOUNTS.person,
        {
          creatorId: ACCOUNTS.person,
          chain: [ACCOUNTS.person, 9001, 9002, 9003, 9004, 9005, 9006],
        },
        Date.now(),
      ),
    );
    const deep = await reassign(lead, worker, second.id);
    expect([deep.status, String(field(deep.body, "message"))]).toEqual([
      422,
      "an agent's chain is at most 8 deep (this one would be 9)",
    ]);
    expect(await budgetOf(lead.id)).toEqual({
      budget: 5_000_000,
      spent: 0,
      allotted: 3_000_000,
    });
  });

  it("suspending an agent keeps its reports and their budgets, so a lift gives it back whole", async () => {
    await world();
    const lead = madeOf(
      await send(
        ACCOUNTS.person,
        await principalSeal("person", "session"),
        "POST",
        "/agents",
        body("lead", 5_000_000),
      ),
    );
    const middle = madeOf(await makes(lead, body("middle", 3_000_000)));
    const one = madeOf(await makes(middle, body("one", 1_000_000)));
    const two = madeOf(await makes(middle, body("two", 500_000)));
    const gone = madeOf(await makes(middle, body("gone", 500_000)));
    const all = [lead, middle, one, two, gone];
    const retired = await send(
      gone.id,
      await principalSeal("person", "session"),
      "POST",
      "/retire",
      { reason: null },
    );
    expect(retired.status).toBe(202);
    await settle(all);
    expect(await budgetOf(middle.id)).toEqual({
      budget: 3_000_000,
      spent: 0,
      allotted: 1_500_000,
    });
    const stopped = await send(
      middle.id,
      await principalSeal("person", "session"),
      "PUT",
      "/stop",
    );
    expect(stopped.status).toBe(200);
    await settle(all);
    // Nothing moves: its reports, their chains and budgets are as they were.
    const stands = async () => {
      for (const report of [one, two])
        expect(await treeOf(report.id)).toEqual({
          creatorId: middle.id,
          chain: [middle.id, lead.id, ACCOUNTS.person],
        });
      expect(await childrenOf(middle.id)).toEqual([one.id, two.id, gone.id]);
      expect(await childrenOf(lead.id)).toEqual([middle.id]);
      expect(await budgetOf(middle.id)).toEqual({
        budget: 3_000_000,
        spent: 0,
        allotted: 1_500_000,
      });
    };
    await stands();
    expect(
      (
        await send(
          middle.id,
          await principalSeal("person", "session"),
          "DELETE",
          "/stop",
        )
      ).status,
    ).toBe(204);
    await settle(all);
    await stands();
  });

  it("a move tried again after its report was rechained finishes", async () => {
    await world();
    const maker = await lead();
    const second = madeOf(await makes(maker, body("second")));
    const worker = madeOf(await makes(maker, body("worker")));
    expect((await reassign(maker, worker, second.id)).status).toBe(202);
    // As if a step rechained it, and failed before the second heard it arrived.
    await within(worker.id, (c) =>
      AgentsSql.rechain(
        c.sql,
        worker.id,
        maker.id,
        {
          creatorId: second.id,
          chain: [second.id, maker.id, ACCOUNTS.person],
        },
        Date.now(),
      ),
    );
    await settle([maker, second, worker]);
    expect(
      await within(maker.id, (c) => TreeSql.selectMove(c.sql, worker.id)),
    ).toBeUndefined();
    expect(await childrenOf(maker.id)).toEqual([second.id]);
    expect(await childrenOf(second.id)).toEqual([worker.id]);
  });

  it("tells a report why it moved and who moved it, for a reassign and not for a retirement", async () => {
    await world();
    const lead = madeOf(
      await send(
        ACCOUNTS.person,
        await principalSeal("person", "session"),
        "POST",
        "/agents",
        body("lead"),
      ),
    );
    const second = madeOf(await makes(lead, body("second")));
    const worker = madeOf(await makes(lead, body("worker")));
    expect((await reassign(lead, worker, second.id)).status).toBe(202);
    const chain = [second.id, lead.id, ACCOUNTS.person];
    const sent = await within(lead.id, (c) => {
      const pending = TreeSql.selectMove(c.sql, worker.id);
      if (pending === undefined) throw new Error("no move");
      const tree = AgentsSql.selectTree(c.sql, lead.id);
      if (tree === undefined) throw new Error("no tree");
      return {
        reassigned: TreeOps.rechainBodyOf(TreeOps.pendingMove(c, pending)),
        retired: TreeOps.rechainBodyOf(TreeOps.retireMove(tree, worker.id)),
      };
    });
    // The reassign's act goes with it: the lead's, on its own token.
    const anyString: unknown = expect.any(String);
    const cause = {
      act: anyString,
      by: {
        kind: "agent",
        id: lead.id,
        owner: ACCOUNTS.person,
        chain: [ACCOUNTS.person],
      },
      admin: false,
      through: { kind: "token", id: anyString, session: null },
    };
    expect(sent).toEqual({
      reassigned: {
        to: second.id,
        chain,
        move: {
          kind: "reassigned",
          byId: lead.id,
          from: lead.id,
          cause,
        },
      },
      retired: { to: ACCOUNTS.person, chain: [ACCOUNTS.person] },
    });
    expect(TreeOps.parseRechain(sent.reassigned)).toEqual(sent.reassigned);
    expect(TreeOps.parseRechain(sent.retired)).toEqual(sent.retired);
    expect(() =>
      TreeOps.parseRechain({ ...sent.retired, move: { kind: "retired" } }),
    ).toThrow();
    expect(() =>
      TreeOps.parseRechain({
        ...sent.reassigned,
        move: { ...sent.reassigned.move, from: -1 },
      }),
    ).toThrow();
    // The child takes it: the move is carried out with it.
    await settle([lead, second, worker]);
    expect((await treeOf(worker.id))?.creatorId).toBe(second.id);
  });

  it("writes a moved report's creator to its audit log, in the reassign's act, copied to its home; a suspension moves nothing", async () => {
    await world();
    const lead = madeOf(
      await send(
        ACCOUNTS.person,
        await principalSeal("person", "session"),
        "POST",
        "/agents",
        body("lead", 5_000_000),
      ),
    );
    const worker = madeOf(await makes(lead, body("worker", 1_000_000)));
    const second = madeOf(await makes(lead, body("second", 2_000_000)));
    const all = [lead, worker, second];
    expect((await reassign(lead, worker, second.id)).status).toBe(202);
    await settle(all);
    const stopped = await send(
      second.id,
      await principalSeal("person", "session"),
      "PUT",
      "/stop",
    );
    expect(stopped.status).toBe(200);
    await settle(all);
    // Its creator's suspension leaves it where it is.
    expect((await treeOf(worker.id))?.creatorId).toBe(second.id);
    const entriesOf = (id: number) =>
      within(id, (c) => AuditSql.selectAfter(c.sql, 0, 10).map((r) => r.entry));
    // Its moves', past its token's from when it was made.
    const entries = (await entriesOf(worker.id)).filter(
      (e) => e.what === "creator",
    );
    const on = { kind: "agent", id: worker.id };
    const who = { kind: "account", id: worker.id };
    // Ids only.
    expect(
      entries.map((e) => [
        e.what,
        e.by?.id,
        e.from,
        e.who,
        e.on,
        e.before,
        e.after,
      ]),
    ).toEqual([
      [
        "creator",
        lead.id,
        { act: null, why: "reassigned" },
        who,
        on,
        { creator: lead.id },
        { creator: second.id },
      ],
    ]);
    // The act is the reassign's, by the lead on its own token.
    const [reassigned] = entries;
    expect(reassigned?.by?.kind).toBe("agent");
    expect(reassigned?.through?.kind).toBe("token");
    // Copied to its home, the person's Tenant, from its own queue.
    const copies = (
      await sentTo(env.TenantDomain, "t" + String(ACCOUNTS.person))
    ).filter(
      (s) =>
        s.path === "/audit/copies" &&
        field(s.body, "origin") === "a" + String(worker.id),
    );
    const sent = copies.flatMap((s): readonly unknown[] => {
      const list = field(s.body, "copies");
      return Array.isArray(list) ? (list as readonly unknown[]) : [];
    });
    expect(
      sent
        .map((c) => {
          const text = field(c, "entry");
          return typeof text === "string"
            ? field(JSON.parse(text), "what")
            : null;
        })
        .filter((what) => what === "creator"),
    ).toEqual(["creator"]);
    expect(await within(worker.id, (c) => AuditSql.drained(c.sql))).toBe(true);
  });

  it("keeps an agent's reports when its session sleeps, ends, or is ended for it, and when it's suspended", async () => {
    await world();
    const lead = madeOf(
      await send(
        ACCOUNTS.person,
        await principalSeal("person", "session"),
        "POST",
        "/agents",
        body("lead"),
      ),
    );
    const middle = madeOf(await makes(lead, body("middle")));
    const report = madeOf(await makes(middle, body("report")));
    const all = [lead, middle, report];
    await within(middle.id, (c) => {
      SessionSql.insert(
        c.sql,
        {
          accountId: middle.id,
          id: "s1",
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
        Date.now(),
      );
      c.sql.exec("UPDATE Session SET state = 'running' WHERE id = 's1'");
    });
    const moved = async (seq: number, state: "asleep" | "ended") =>
      (
        await send(
          middle.id,
          await serviceSeal("auth", "runner-queue/moved", { for: middle.id }),
          "POST",
          "/session/moved",
          {
            kind: "session/moved",
            agentId: middle.id,
            session: "s1",
            runner: "r1",
            seq,
            state,
            why: null,
            nativeId: "n-s1",
            workdir: "/work/middle",
            kept: null,
            until: null,
            remoteControlUrl: null,
            remoteControlLink: null,
            asking: null,
            ran: null,
          },
        )
      ).status;
    const stays = async () => {
      await settle(all);
      expect((await treeOf(report.id))?.creatorId).toBe(middle.id);
      expect(await childrenOf(middle.id)).toEqual([report.id]);
    };
    expect(await moved(1, "asleep")).toBe(204);
    await stays();
    expect(await moved(2, "ended")).toBe(204);
    expect(
      await within(middle.id, (c) =>
        SessionSql.select(c.sql, { accountId: middle.id, id: "s1" }),
      ),
    ).toMatchObject({ state: "ended" });
    await stays();
    for (const [method, path] of [
      ["DELETE", "/session"],
      ["PUT", "/stop"],
    ] as const) {
      await send(
        middle.id,
        await principalSeal("person", "session"),
        method,
        path,
      );
      await stays();
    }
  });
});

describe("what an agent may start agents on (#236)", () => {
  const CAPS = {
    models: ["claude-sonnet-5-5", "claude-haiku-5-5"],
    effort: "high",
  };
  const standingOf = (id: number) =>
    within(id, (c) => AgentsSql.selectStanding(c.sql, id));
  /** `as` starts `id` (no runner: past every check, it's refused for having none). */
  const startAs = async (id: number, as: string, over: object = {}) =>
    await send(id, as, "POST", "/session", {
      runner: "r-none",
      goal: null,
      message: null,
      fresh: true,
      resume: false,
      ...over,
    });

  it("left without it, may start agents on any", async () => {
    await world();
    const maker = await lead();
    expect(await standingOf(maker.id)).toMatchObject({
      models: null,
      effort: null,
    });
    const worker = madeOf(await makes(maker, body("worker")));
    const seal = await verified(maker.id, maker.token);
    const any = await startAs(worker.id, seal, {
      model: "claude-opus-5-5",
      effort: "max",
    });
    expect(field(any.body, "type")).not.toBe("forbidden");
  });

  it("keeps its models and effort as given, and refuses what isn't one", async () => {
    await world();
    const maker = await lead(null, CAPS);
    expect(await standingOf(maker.id)).toMatchObject(CAPS);
    for (const bad of [
      { models: ["claude-sonnet-5-5", "--x"] },
      { models: "claude-sonnet-5-5" },
      { effort: "hihg" },
    ]) {
      const made = await send(
        ACCOUNTS.person,
        await principalSeal("person", "session"),
        "POST",
        "/agents",
        { ...body("bad"), ...bad },
      );
      expect(made.status, JSON.stringify(bad)).toBe(422);
    }
  });

  it("refuses a start past it, naming what's allowed; within it, or by its person, goes on", async () => {
    await world();
    const maker = await lead(null, CAPS);
    const worker = madeOf(
      // Within its maker's; its own limits what it gives, never what it runs on.
      await makes(maker, { ...body("worker"), models: [], effort: "low" }),
    );
    const seal = await verified(maker.id, maker.token);
    const opus = await startAs(worker.id, seal, { model: "claude-opus-5-5" });
    expect([opus.status, field(opus.body, "message")]).toEqual([
      403,
      "mona/lead may not start agents on this: model: claude-opus-5-5 (yours: Sonnet 5.5 (claude-sonnet-5-5), Haiku 5.5 (claude-haiku-5-5))",
    ]);
    // An alias isn't a name listed, and a word that isn't an effort isn't within one.
    expect((await startAs(worker.id, seal, { model: "sonnet" })).status).toBe(
      403,
    );
    const max = await startAs(worker.id, seal, { effort: "max" });
    expect(String(field(max.body, "message"))).toContain(
      "effort: max (yours: up to high)",
    );
    expect((await startAs(worker.id, seal, { effort: "hihg" })).status).toBe(
      403,
    );
    // Within it, the start goes on to what else is wrong with it.
    const within_ = await startAs(worker.id, seal, {
      model: "claude-sonnet-5-5",
      effort: "high",
    });
    expect(within_.status).not.toBe(403);
    // A person's start isn't held to any agent's limits.
    const person = await principalSeal("person", "session");
    const theirs = await startAs(worker.id, person, {
      model: "claude-opus-5-5",
      effort: "max",
    });
    expect(theirs.status).not.toBe(403);
    // What's chosen for it already counts as given at the next start the agent asks.
    expect(
      (
        await send(worker.id, person, "PUT", "/session/model", {
          model: "claude-opus-5-5",
        })
      ).status,
    ).toBe(200);
    expect((await startAs(worker.id, seal)).status).toBe(403);
  });

  it("holds an agent's own choice for one it may start, never a person's", async () => {
    await world();
    const maker = await lead(null, CAPS);
    const worker = madeOf(await makes(maker, { ...body("worker"), ...CAPS }));
    const seal = await verified(maker.id, maker.token);
    const choose = (as: string, b: object) =>
      send(worker.id, as, "PUT", "/session/model", b);
    const past = await choose(seal, { model: "claude-opus-5-5" });
    expect([past.status, field(past.body, "type")]).toEqual([403, "forbidden"]);
    expect(String(field(past.body, "message"))).toContain(
      "yours: Sonnet 5.5 (claude-sonnet-5-5), Haiku 5.5 (claude-haiku-5-5)",
    );
    expect(
      await within(worker.id, (c) =>
        SessionSql.selectModelChoice(c.sql, worker.id),
      ),
    ).toEqual({ model: null, effort: null });
    expect(
      (await choose(seal, { model: "claude-haiku-5-5", effort: "low" })).status,
    ).toBe(200);
    const person = await principalSeal("person", "session");
    expect((await choose(person, { effort: "max" })).status).toBe(200);
  });

  it("lowered, holds what it makes from then on, and leaves those it made as they were", async () => {
    await world();
    const maker = await lead();
    const helper = madeOf(await makes(maker, body("helper")));
    const set = await send(
      maker.id,
      await principalSeal("person", "session"),
      "PUT",
      "/starts",
      CAPS,
    );
    expect(set.status).toBe(200);
    await runDurableObjectAlarm(stub(maker.id));
    expect(await standingOf(helper.id)).toMatchObject({
      models: null,
      effort: null,
    });
    const past = await makes(maker, { ...body("past"), effort: "max" });
    expect(past.status).toBe(403);
    expect(String(field(past.body, "message"))).toContain("effort: max");
  });
});

describe("a subtree's move, a page at a time (agents/repath)", () => {
  it("costs a full page no more than its type declares, whatever the subtree's size", async () => {
    await world();
    const from = "00000000000000aa";
    const to = "00000000000000bb";
    await within(ACCOUNTS.person, (context) => {
      for (let i = 0; i < 120; i++) {
        const id = 1_073_800_000 + i;
        context.sql.exec(
          "INSERT INTO OwnedAgent (accountId, name, nameLc, displayName, creatorId, createdAt, made, path) " +
            "VALUES (?, ?, ?, ?, ?, 0, 1, ?)",
          id,
          "sub" + String(i),
          "sub" + String(i),
          "sub" + String(i),
          ACCOUNTS.person,
          from + id.toString(16).padStart(16, "0"),
        );
      }
    });
    const step = async (): Promise<{ read: number; written: number }> =>
      await within(
        ACCOUNTS.person,
        async (context) =>
          await spentBy(context, (c) =>
            AgentsActor.receive(
              { context: c },
              { type: "agents/repath", from, to },
            ),
          ),
      );
    expectWithin("agents/repath", await step());
    expectWithin("agents/repath", await step());
    expectWithin("agents/repath", await step());
    expect(
      await within(ACCOUNTS.person, (context) =>
        context.sql
          .exec<{ n: number }>(
            "SELECT count(*) AS n FROM OwnedAgent WHERE path LIKE ? || '%'",
            to,
          )
          .one(),
      ),
    ).toEqual({ n: 120 });
  });
});

describe("the secrets an agent is given as it's made", () => {
  const keys = () => env.KeysDomain.getByName("a" + String(ACCOUNTS.person));
  /** What the person's keys object was asked to give, and to whom. */
  const given = async (): Promise<unknown[]> =>
    (await sentTo(env.KeysDomain, "a" + String(ACCOUNTS.person)))
      .filter((s) => s.path.endsWith("/select"))
      .map((s) => ({ path: s.path, body: s.body }));
  const refuse = (): Promise<void> =>
    runInDurableObject(keys(), (_, state) =>
      state.storage.put("refuseSecrets", true),
    );
  const selectOf = (id: number): string =>
    "/codespaces/agents/" + String(id) + "/select";
  /** Who each giving says acts, for its audit entry: the person signed in, or the lead on its own token. */
  const PERSON = {
    by: { kind: "user", id: ACCOUNTS.person, owner: null, chain: [] },
    through: { kind: "signed-in", id: null, session: null },
    login: "mona",
  };
  const asLead = (id: number) => {
    const anyString: unknown = expect.any(String);
    return {
      by: {
        kind: "agent",
        id,
        owner: ACCOUNTS.person,
        chain: [ACCOUNTS.person],
      },
      through: { kind: "token", id: anyString, session: null },
      login: "mona/lead",
    };
  };

  it("are those a person names, by the person", async () => {
    await world();
    const seal = await principalSeal("person", "session");
    const made = madeOf(
      await send(ACCOUNTS.person, seal, "POST", "/agents", {
        ...body("lead"),
        secrets: ["DEPLOY"],
      }),
    );
    expect(await given()).toEqual([
      {
        path: selectOf(made.id),
        body: { actor: PERSON, home: null, names: ["DEPLOY"], makerId: null },
      },
    ]);
  });

  it("are asked for in the making agent's name, and one refused leaves no agent", async () => {
    await world();
    const maker = await lead();
    const asked = { ...body("worker"), secrets: ["DEPLOY"] };
    const worker = madeOf(await makes(maker, asked));
    expect(await given()).toEqual([
      {
        path: selectOf(worker.id),
        body: {
          actor: asLead(maker.id),
          home: null,
          names: ["DEPLOY"],
          makerId: maker.id,
        },
      },
    ]);
    await refuse();
    const second = { ...body("second"), secrets: ["PRIVATE"] };
    const refused = await makes(maker, second);
    expect([refused.status, field(refused.body, "type")]).toEqual([
      403,
      "secret-not-yours",
    ]);
    // Its name is free, and its maker has only the one below it.
    expect(
      await within(maker.id, (c) =>
        c.sql.exec("SELECT COUNT(*) AS n FROM TreeChild").toArray(),
      ),
    ).toEqual([{ n: 1 }]);
    madeOf(await makes(maker, body("second")));
  });

  it("are what the try that finishes making it names, and nothing an earlier one did", async () => {
    await world();
    const seal = await principalSeal("person", "session");
    const maker = await lead();
    for (const [name, by] of [
      ["mine", null],
      ["worker", maker.id],
    ] as const) {
      const tries = async (secrets: readonly string[]) => {
        const asked = { ...body(name), secrets };
        return madeOf(
          by === null
            ? await send(ACCOUNTS.person, seal, "POST", "/agents", asked)
            : await makes(maker, asked),
        );
      };
      const before = (await given()).length;
      const made = await tries(["DEPLOY", "NPM"]);
      // Fewer, then none: each try is given to the keys object whole, and it replaces what was there.
      for (const secrets of [["DEPLOY"], []]) {
        await runInDurableObject(stubOf("person"), (_, state) => {
          state.storage.sql.exec(
            "UPDATE OwnedAgent SET made = 0 WHERE accountId = ?",
            made.id,
          );
        });
        expect((await tries(secrets)).id).toBe(made.id);
      }
      expect((await given()).slice(before)).toEqual(
        [["DEPLOY", "NPM"], ["DEPLOY"], []].map((names) => ({
          path: selectOf(made.id),
          body: {
            actor: by === null ? PERSON : asLead(by),
            home: null,
            names,
            makerId: by,
          },
        })),
      );
    }
  });

  it("are none at an organization, and a list of names", async () => {
    await world();
    const seal = await principalSeal("person", "session");
    for (const secrets of ["DEPLOY", [1], Array(101).fill("A")])
      expect(
        (
          await send(ACCOUNTS.person, seal, "POST", "/agents", {
            ...body("lead"),
            secrets,
          })
        ).status,
      ).toBe(422);
    expect(await given()).toEqual([]);
    expect((await construct("org")).status).toBe(201);
    await setMembers("org", ["person"], []);
    await ownsRepos("org", [501, 502]);
    const refused = await send(ACCOUNTS.org, seal, "POST", "/agents", {
      ...body("lead"),
      secrets: ["DEPLOY"],
    });
    expect(refused.status).toBe(422);
    expect(String(field(refused.body, "message"))).toContain(
      "an organization's agent uses the secrets of the organization",
    );
  });
});

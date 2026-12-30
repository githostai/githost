// Everybody under an agent made to spend from its one budget (githost#1139), in workerd and end to end:
// agents that made each other, the queues that carry the money between them, and what each of them hears.
// Whatever happens halfway, what the team can spend afterward is the number a person asked for.
import * as QueueSql from "@githost/lib/queue-sql";
import {
  env,
  runDurableObjectAlarm,
  runInDurableObject,
} from "cloudflare:test";
import { beforeEach, describe, expect, it } from "vitest";
import * as Account from "../../src/account/account.ts";
import type * as Agents from "../../src/agents/agents.ts";
import * as BudgetMoneyOps from "../../src/budget/budget-money-ops.ts";
import type * as Budget from "../../src/budget/budget.ts";
import * as GatherOps from "../../src/budget/gather-ops.ts";
import * as GatherSql from "../../src/budget/gather-sql.ts";
import * as Gather from "../../src/budget/gather.ts";
import * as Ledger from "../../src/budget/ledger.ts";
import * as LedgerSql from "../../src/budget/ledger-sql.ts";
import * as SessionSql from "../../src/session/session-sql.ts";
import * as TreeSql from "../../src/tree/tree-sql.ts";
import { AGENTS_FIXTURES } from "../fixtures/agents.ts";
import {
  ACCOUNTS,
  type Account as FixtureAccount,
} from "../fixtures/fixture.ts";
import * as Money from "./money.ts";
import {
  construct,
  makeWorld,
  principalSeal,
  sentTo,
  serviceSeal,
} from "./replay.ts";
import { countRowsAt, expectWithinRoute } from "./rows-at.ts";

const USD = 1e6;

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

const as = async (
  who: FixtureAccount,
  id: number,
  method: string,
  path: string,
  body: unknown = null,
): Promise<Answer> =>
  await send(id, await principalSeal(who, "session"), method, path, body);

const within = <R>(
  id: number,
  run: (context: Account.Context) => R,
): Promise<R> => Money.inAccount(id, run);

interface Agent {
  readonly id: number;
  readonly token: string;
}

const asked = (name: string, dollars: number | null): Agents.CreateBody => ({
  name,
  displayName: null,
  budget: dollars === null ? null : dollars * USD,
  given: null,
  models: null,
  effort: null,
  mayStart: true,
  secrets: [],
});

function madeOf({ status, body }: Answer): Agent {
  expect([status, field(body, "message")]).toEqual([201, undefined]);
  const id = field(body, "agent", "accountId");
  const token = field(body, "token", "token");
  if (typeof id !== "number" || typeof token !== "string")
    throw new Error("no agent");
  return { id, token };
}

/** The seal an agent acts on. */
async function sealOf({ id, token }: Agent): Promise<string> {
  const { body } = await send(id, token, "POST", "/verify", {
    aud: ["repo", "auth"],
    rid: "t",
    meter: null,
  });
  const seal = field(body, "seal");
  if (typeof seal !== "string") throw new Error(JSON.stringify(body));
  return seal;
}

const making = async (
  maker: Agent,
  name: string,
  dollars: number | null,
): Promise<Answer> =>
  await send(
    ACCOUNTS.person,
    await sealOf(maker),
    "POST",
    "/agents",
    asked(name, dollars),
  );

const makes = async (
  maker: Agent,
  name: string,
  dollars: number | null,
): Promise<Agent> => madeOf(await making(maker, name, dollars));

/** `funder` hands `to`, one it made, `dollars` of the budget it spends from. */
const hands = async (
  funder: Agent,
  to: Agent,
  dollars: number,
): Promise<number> =>
  (
    await send(
      funder.id,
      await sealOf(funder),
      "PUT",
      "/budget/children/" + String(to.id),
      { amount: dollars * USD },
    )
  ).status;

const stateOf = (id: number): Promise<Budget.State> =>
  within(id, Money.stateOf);

/** What can still be spent from the budgets of `agents`, their own, in dollars. */
async function canSpend(agents: readonly Agent[]): Promise<number> {
  let sum = 0;
  for (const { id } of agents)
    sum += await within(id, (c) =>
      c.entity.retiredAt === null &&
      LedgerSql.from(c) === c.entity.accountId &&
      LedgerSql.booksOf(c).limited
        ? Math.max(0, Ledger.leftOf(LedgerSql.booksOf(c)) ?? 0)
        : 0,
    );
  return sum / USD;
}

/** Run what `id` has queued about money and moves, due or not. False: it had nothing. */
async function turn(id: number): Promise<boolean> {
  const queued = await runInDurableObject(stub(id), async (_i, state) => {
    const { length } = state.storage.sql
      .exec(
        "UPDATE actor_queue SET scheduled = 0 WHERE type LIKE 'budget/%' OR type LIKE 'tree/%' OR type = 'queue/group' RETURNING type",
      )
      .toArray();
    // Those a walk waits to ask again too.
    state.storage.sql.exec("UPDATE BudgetGatherMember SET dueAt = 0");
    if (length > 0) await state.storage.setAlarm(Date.now());
    return length > 0;
  });
  if (queued) await runDurableObjectAlarm(stub(id));
  return queued;
}

const isGathering = (id: number): Promise<boolean> =>
  within(id, (c) =>
    ["take", "tell"].includes(GatherSql.select(c.sql, id)?.phase ?? ""),
  );

/** Is there anything about money still queued at `id`? */
const isMoving = (id: number): Promise<boolean> =>
  within(
    id,
    (c) =>
      c.sql
        .exec(
          "SELECT 1 FROM actor_queue WHERE type LIKE 'budget/%' OR type = 'queue/group' LIMIT 1",
        )
        .toArray().length > 0,
  );

/**
 * Run everybody's queues until nothing about money has been left for two rounds: a retirement goes on
 * after that, with its repositories.
 */
async function settle(agents: readonly Agent[]): Promise<void> {
  let quiet = 0;
  for (let round = 0; round < 60; round++) {
    for (const { id } of agents) await turn(id);
    let moving = false;
    for (const { id } of agents) moving = (await isMoving(id)) || moving;
    quiet = moving ? 0 : quiet + 1;
    if (quiet === 2) return;
  }
  const left: unknown[] = [];
  for (const { id } of agents)
    left.push(
      id,
      ...(await within(id, (c) =>
        c.sql
          .exec(
            "SELECT type, payload FROM actor_queue WHERE type LIKE 'budget/%' OR type LIKE 'tree/%' OR type = 'queue/group'",
          )
          .toArray(),
      )),
    );
  throw new Error("it never settles: " + JSON.stringify(left));
}

/**
 * What `ask` answers, asked again as a 503 says to: an agent whose budget was just taken away is in between
 * until the one above has heard of it.
 */
async function retried<A extends { readonly status: number }>(
  agents: readonly Agent[],
  ask: () => Promise<A>,
): Promise<A> {
  let answer = await ask();
  for (let i = 0; i < 3 && answer.status === 503; i++) {
    for (const { id } of agents) await turn(id);
    answer = await ask();
  }
  return answer;
}

/** The budget's lines each has heard. */
const heardOf = async (id: number): Promise<unknown[]> =>
  (await sentTo(env.InboxDomain, "i" + String(id)))
    .filter(({ path }) => path === "/deliver")
    .map(({ body }) => field(body, "subject", "title"))
    .filter((t) => typeof t === "string" && t.startsWith("Budget:"));

/** `id`'s session, in `state`: at work, or asleep because its budget ran out. */
const stands = (id: number, state: "running" | "asleep"): Promise<void> =>
  within(id, (c) => {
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
    c.sql.exec(
      "UPDATE Session SET state = ?, wakeRefused = ?, stopCause = ? WHERE id = 's1'",
      state,
      ...(state === "asleep"
        ? ["Its budget is spent", "budget"]
        : [null, null]),
    );
  });

/**
 * lead, with $100 from its person, over scout ($40) and relay ($20, and $5 more from the person); deep under
 * scout, with $10 of scout's; and plain under relay, with none of its own.
 */
async function team() {
  const lead = madeOf(
    await as("person", ACCOUNTS.person, "POST", "/agents", asked("lead", 100)),
  );
  const scout = await makes(lead, "scouting", 40);
  const relay = await makes(lead, "relay", 20);
  const deep = await makes(scout, "deep", 10);
  const plain = await makes(relay, "plain", null);
  expect(
    (await as("person", relay.id, "POST", "/budget/fund", { amount: 5 * USD }))
      .status,
  ).toBe(200);
  const all = [lead, scout, relay, deep, plain];
  await settle(all);
  expect(await canSpend(all)).toBe(105);
  return { lead, scout, relay, deep, plain, all };
}

/** The person makes everyone under `lead` spend from it: `dollars` more in all. */
const presses = async (lead: Agent, dollars: number): Promise<Answer> =>
  await as("person", lead.id, "PUT", "/budget", {
    more: dollars * USD,
    was: (await stateOf(lead.id)).budget,
    takeBack: true,
  });

const gatheringOf = async (id: number): Promise<unknown> =>
  field((await as("person", id, "GET", "/budget")).body, "gathering");

beforeEach(async () => {
  await makeWorld(AGENTS_FIXTURES.create);
});

describe("everybody under an agent made to spend from its one budget (githost#1139)", () => {
  it("takes back what each has left, whoever gave it, and then sets the number: what's gone, and that much more", async () => {
    const { lead, scout, relay, deep, plain, all } = await team();
    await within(scout.id, (c) => {
      Money.spent(c, 4 * USD);
    });
    await within(deep.id, (c) => {
      Money.spent(c, 3 * USD);
    });
    // It had run out.
    await within(relay.id, (c) => {
      Money.spent(c, 25 * USD);
    });
    const answer = await presses(lead, 10);
    expect(answer).toMatchObject({
      status: 200,
      body: { set: true, gathering: true, state: { budget: 100 * USD } },
    });
    expect(await gatheringOf(lead.id)).toEqual({
      more: 10 * USD,
      by: "mona",
      at: expect.any(Number) as unknown,
      agents: 2,
      waiting: 2,
      kept: 0,
      silent: [],
    });
    await settle(all);
    expect(await gatheringOf(lead.id)).toBeUndefined();
    expect(await canSpend(all)).toBe(10);
    // $4 and $3 below scout's, and relay's $25, $5 of it the person's own.
    const { budget, spent, allotted } = await stateOf(lead.id);
    expect((budget ?? 0) - spent - allotted).toBe(10 * USD);
    for (const { id } of [scout, relay, deep, plain])
      expect(await within(id, (c) => LedgerSql.booksOf(c).limited)).toBe(false);
    // What it says next is what the lead has: everyone's to share.
    const above = await as("person", deep.id, "GET", "/budget/above");
    expect(above.body).toEqual({
      next: { budgetId: lead.id, left: 10 * USD },
    });
  });

  it("tells each that's at work, or waits for money, once, with what there is to share at the end", async () => {
    const { lead, scout, relay, deep, plain, all } = await team();
    await stands(lead.id, "running");
    await stands(scout.id, "running");
    await within(relay.id, (c) => {
      Money.spent(c, 25 * USD);
    });
    // Both had run out, plain by spending from relay's.
    await stands(relay.id, "asleep");
    await stands(plain.id, "asleep");
    await settle(all);
    const before = new Map<number, number>();
    for (const { id } of all) before.set(id, (await heardOf(id)).length);
    await presses(lead, 12);
    await settle(all);
    const since = async ({ id }: Agent) =>
      (await heardOf(id)).slice(before.get(id));
    const shares =
      "Budget: you and everyone under mona/lead spend from its budget now, $12.00 left to share";
    expect(await since(scout)).toEqual([shares]);
    expect(await since(relay)).toEqual([shares]);
    expect(await since(plain)).toEqual([shares]);
    // At rest, and short of nothing.
    expect(await since(deep)).toEqual([]);
    expect(await since(lead)).toEqual([
      "Budget: set to $32.00, for you and everyone under you, $12.00 left to share",
    ]);
  });

  it("asked for nothing more, it stops them all", async () => {
    const { lead, scout, all } = await team();
    await stands(scout.id, "running");
    await presses(lead, 0);
    await settle(all);
    expect(await canSpend(all)).toBe(0);
    expect((await stateOf(lead.id)).exhaustedAt).not.toBeNull();
    expect((await heardOf(scout.id)).at(-1)).toBe(
      "Budget: you and everyone under mona/lead spend from its budget now. It's spent, so nothing more is sent to the model until it's raised. Save your work now",
    );
  });

  // What can happen while it goes on, at each point it can: once `after` of the queues have had a turn.
  type Team = Awaited<ReturnType<typeof team>>;
  const MEANWHILE: Readonly<
    Record<string, (t: Team) => Promise<readonly Agent[]>>
  > = {
    "an agent with one below it retires": async ({ scout }) => {
      const { status } = await as("person", scout.id, "POST", "/retire", {
        reason: null,
      });
      expect(status).toBe(202);
      return [];
    },
    "the lowest retires": async ({ deep }) => {
      await as("person", deep.id, "POST", "/retire", { reason: null });
      return [];
    },
    "one is handed to another beside it": async ({ lead, scout, relay }) => {
      const { status } = await send(
        lead.id,
        await sealOf(lead),
        "POST",
        "/tree/children/" + String(scout.id) + "/reassign",
        { to: relay.id },
      );
      expect(status).toBe(202);
      return [];
    },
    "one below makes another, with a budget": async ({ relay, all }) => {
      const { answer } = await retried(all, () =>
        making(relay, "fresh", 3).then((made) => ({
          status: made.status,
          answer: made,
        })),
      );
      return [madeOf(answer)];
    },
    "one hands more to one below it": async ({ scout, deep, all }) => {
      const { status } = await retried(all, async () => ({
        status: await hands(scout, deep, 2),
      }));
      expect(status).toBe(200);
      return [];
    },
    "it's pressed again": async ({ lead }) => {
      expect(await presses(lead, 10)).toMatchObject({ status: 200 });
      return [];
    },
  };
  for (const [what, happens] of Object.entries(MEANWHILE))
    it.each([0, 1, 2, 4, 7])(
      `comes to the same number though ${what}, after %i turns`,
      async (after) => {
        const t = await team();
        await within(t.deep.id, (c) => {
          Money.spent(c, 1 * USD);
        });
        await presses(t.lead, 10);
        for (let i = 0; i < after; i++)
          await turn(t.all[i % t.all.length]?.id ?? 0);
        const all = [...t.all, ...(await happens(t))];
        await settle(all);
        expect(await isGathering(t.lead.id)).toBe(false);
        expect(await canSpend(all)).toBe(10);
      },
    );

  it("adds what a person gives meanwhile, and stops at a number they set by hand", async () => {
    const { lead, all } = await team();
    await presses(lead, 10);
    await turn(lead.id);
    await as("person", lead.id, "POST", "/budget/fund", { amount: 7 * USD });
    await settle(all);
    expect(await canSpend(all)).toBe(17);

    await makeWorld(AGENTS_FIXTURES.create);
    const next = await team();
    await presses(next.lead, 10);
    const { budget } = await stateOf(next.lead.id);
    const set = await as("person", next.lead.id, "PUT", "/budget", {
      budget: 90 * USD,
      was: budget,
    });
    expect(set.body).toMatchObject({ set: true, state: { budget: 90 * USD } });
    await settle(next.all);
    expect((await stateOf(next.lead.id)).budget).toBe(90 * USD);
  });

  it("tells whoever pressed, once, that it's taking long, and settles that when it's done", async () => {
    const { lead, relay, all } = await team();
    const rows = await within(relay.id, (c) => {
      const kept = c.sql
        .exec<{ since: number; budgetId: number }>(
          "SELECT since, budgetId FROM SpendsFrom",
        )
        .toArray();
      c.sql.exec("DELETE FROM SpendsFrom");
      return kept;
    });
    const notices = async () =>
      (await sentTo(env.InboxDomain, "i" + String(ACCOUNTS.person)))
        .filter(({ path }) => path === "/deliver")
        .map(({ body }) => [
          field(body, "subject", "title"),
          field(body, "settled"),
        ])
        .filter(([title]) => String(title).includes("everyone under it"));
    await presses(lead, 10);
    const others = all.filter((a) => a !== relay);
    for (let i = 0; i < 3; i++) for (const { id } of others) await turn(id);
    expect(await notices()).toEqual([]);
    await within(lead.id, (c) =>
      c.sql.exec("UPDATE BudgetGather SET at = at - 700000").toArray(),
    );
    for (let i = 0; i < 3; i++) for (const { id } of others) await turn(id);
    const late = [
      "The $10.00 for mona/lead and everyone under it isn't set yet: one of them hasn't given back what it has, and githost keeps trying. Until then they can spend what they could before, unless you stop them",
      undefined,
    ];
    expect(await notices()).toEqual([late]);
    // Back to when they pressed: a budget given after that would stay.
    await within(lead.id, (c) =>
      c.sql.exec("UPDATE BudgetGather SET at = at + 700000").toArray(),
    );
    await within(relay.id, (c) => {
      for (const { since, budgetId } of rows)
        c.sql.exec(
          "INSERT INTO SpendsFrom (accountId, since, budgetId) VALUES (?, ?, ?)",
          relay.id,
          since,
          budgetId,
        );
    });
    await settle(all);
    expect(await canSpend(all)).toBe(10);
    expect(await notices()).toEqual([
      late,
      ["The $10.00 for mona/lead and everyone under it: it's set now", true],
    ]);
  });

  it("ends when the account goes back to a moment it was going on, and no number is set from then", async () => {
    const { lead, all } = await team();
    await presses(lead, 10);
    await turn(lead.id);
    expect(await isGathering(lead.id)).toBe(true);
    const { budget } = await stateOf(lead.id);
    expect(
      (
        await send(
          lead.id,
          await serviceSeal("api", "admin", { for: ACCOUNTS.admin }),
          "POST",
          "/pitr/ended",
          { at: Date.now() },
        )
      ).status,
    ).toBe(204);
    await settle(all);
    expect(await isGathering(lead.id)).toBe(false);
    expect((await stateOf(lead.id)).budget).toBe(budget);
  });

  it("waits for one that doesn't answer, says which, and sets the number once it does", async () => {
    const { lead, relay, all } = await team();
    const others = all.filter((a) => a !== relay);
    // It can't say whose budget it spends from: a 503.
    const rows = await within(relay.id, (c) => {
      const kept = c.sql
        .exec<{ since: number; budgetId: number }>(
          "SELECT since, budgetId FROM SpendsFrom",
        )
        .toArray();
      c.sql.exec("DELETE FROM SpendsFrom");
      return kept;
    });
    await presses(lead, 10);
    for (let round = 0; round < 6; round++)
      for (const { id } of others) await turn(id);
    expect(await gatheringOf(lead.id)).toMatchObject({
      waiting: 1,
      silent: [
        {
          id: relay.id,
          why: expect.stringContaining("isn't set up") as unknown,
        },
      ],
    });
    expect((await stateOf(lead.id)).budget).toBeGreaterThan(50 * USD);
    await within(relay.id, (c) => {
      for (const { since, budgetId } of rows)
        c.sql.exec(
          "INSERT INTO SpendsFrom (accountId, since, budgetId) VALUES (?, ?, ?)",
          relay.id,
          since,
          budgetId,
        );
    });
    await settle(all);
    expect(await canSpend(all)).toBe(10);
  });

  it("counts what a retired agent sent back of a person's money too, which came to the lead with nobody's name on it", async () => {
    const { lead, relay, all } = await team();
    await as("person", relay.id, "POST", "/budget/fund", { amount: 200 * USD });
    await as("person", relay.id, "POST", "/retire", { reason: null });
    await settle(all);
    await presses(lead, 10);
    await settle(all);
    expect(await canSpend(all)).toBe(10);
  });

  it("is a person's to do, one who may fund it; an agent, a stranger and a stale number are refused", async () => {
    const { lead, scout } = await team();
    const body = { more: USD, was: 100 * USD, takeBack: true };
    expect(
      (await send(lead.id, await sealOf(lead), "PUT", "/budget", body)).status,
    ).toBe(403);
    expect(
      (await send(scout.id, await sealOf(lead), "PUT", "/budget", body)).status,
    ).toBe(403);
    expect((await as("stranger", lead.id, "PUT", "/budget", body)).status).toBe(
      404,
    );
    expect(
      (await as("person", lead.id, "PUT", "/budget", { ...body, was: USD }))
        .body,
    ).toMatchObject({ set: false, state: { budget: 100 * USD } });
    expect(await isGathering(lead.id)).toBe(false);
  });

  it("sets what may still be spent, whatever is gone, with nobody else's touched", async () => {
    const { lead, scout, all } = await team();
    await within(lead.id, (c) => {
      Money.spent(c, 6 * USD);
    });
    const set = await as("person", lead.id, "PUT", "/budget", {
      more: 9 * USD,
      was: 100 * USD,
      takeBack: false,
    });
    expect(set.body).toMatchObject({
      set: true,
      state: { budget: 75 * USD, spent: 6 * USD, allotted: 60 * USD },
    });
    await settle(all);
    expect((await stateOf(scout.id)).budget).toBe(40 * USD);
  });

  it("has what was set aside for an agent that was never made come back, though its maker has no budget by then", async () => {
    const { lead, scout, all } = await team();
    const never = 2 ** 40 + 900_001;
    // As TreeOps.startMaking leaves it, before the child's own account is there.
    await within(scout.id, (c) => {
      TreeSql.insertChild(c.sql, never, Date.now());
    });
    expect(
      await within(scout.id, (context) =>
        BudgetMoneyOps.shareMaking(
          {
            context,
            rid: "test",
            admitted: { onlyAsAdmin: false, reason: undefined },
            caller: { kind: "anonymous" },
          },
          never,
          { amount: 4 * USD, again: false },
          Date.now(),
        ),
      ),
    ).toBe(scout.id);
    await presses(lead, 10);
    // The number waits for it. Two rounds: `turn` skips the waits between asking the same one again, and
    // after MOST_AGAIN the number is set without it.
    for (let round = 0; round < 2; round++)
      for (const { id } of all) await turn(id);
    expect(await isGathering(lead.id)).toBe(true);
    await within(scout.id, (c) => {
      c.storage.transactionSync(() => {
        TreeSql.deleteChild(c.sql, never);
        BudgetMoneyOps.unshareMaking(c, never, Date.now());
      });
    });
    await settle(all);
    expect(await canSpend(all)).toBe(10);
    // The lead spent nothing, and neither did anybody else.
    expect((await stateOf(lead.id)).spent).toBe(0);
  });

  /** `maker` has set $4 aside for an agent that isn't there yet, as TreeOps.startMaking leaves it. */
  const NEVER = 2 ** 40 + 900_001;
  const setsAside = async (maker: Agent): Promise<number> => {
    await within(maker.id, (c) => {
      TreeSql.insertChild(c.sql, NEVER, Date.now());
    });
    return await within(maker.id, (context) =>
      BudgetMoneyOps.shareMaking(
        {
          context,
          rid: "test",
          admitted: { onlyAsAdmin: false, reason: undefined },
          caller: { kind: "anonymous" },
        },
        NEVER,
        { amount: 4 * USD, again: false },
        Date.now(),
      ),
    );
  };

  /** Turns for everybody until the walk is over, `most` at most. */
  const walks = async (lead: Agent, all: readonly Agent[], most: number) => {
    for (let i = 0; i < most && (await isGathering(lead.id)); i++)
      for (const { id } of all) await turn(id);
    return !(await isGathering(lead.id));
  };

  it("sets the number though the lead couldn't be reached as what was set aside went on to it", async () => {
    const { lead, scout, all } = await team();
    expect(await setsAside(scout)).toBe(scout.id);
    await presses(lead, 10);
    await turn(lead.id);
    expect(await within(scout.id, (c) => LedgerSql.from(c))).toBe(lead.id);
    // The lead can't say whose budget it spends from: a 503.
    const rows = await within(lead.id, (c) => {
      const kept = c.sql
        .exec<{ since: number; budgetId: number }>(
          "SELECT since, budgetId FROM SpendsFrom",
        )
        .toArray();
      c.sql.exec("DELETE FROM SpendsFrom");
      return kept;
    });
    await within(scout.id, (c) => {
      c.storage.transactionSync(() => {
        TreeSql.deleteChild(c.sql, NEVER);
        BudgetMoneyOps.unshareMaking(c, NEVER, Date.now());
      });
    });
    await turn(scout.id);
    await within(lead.id, (c) => {
      for (const { since, budgetId } of rows)
        c.sql.exec(
          "INSERT INTO SpendsFrom (accountId, since, budgetId) VALUES (?, ?, ?)",
          lead.id,
          since,
          budgetId,
        );
    });
    expect(await walks(lead, all, 20)).toBe(true);
    await settle(all);
    expect(await canSpend(all)).toBe(10);
  });

  it("takes back what was set aside for an agent out of its maker's own budget, though it's made only after its maker was asked", async () => {
    const { lead, scout, all } = await team();
    expect(await setsAside(scout)).toBe(scout.id);
    await presses(lead, 10);
    for (let i = 0; i < 3; i++) for (const { id } of all) await turn(id);
    const made = await stub(NEVER).fetch("https://auth/", {
      method: "POST",
      headers: {
        Authorization:
          "Bearer " + (await serviceSeal("auth", "create", { for: NEVER })),
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        accountId: NEVER,
        login: "mona/late",
        type: "Bot",
        name: "late",
        ownerId: ACCOUNTS.person,
        mayStart: true,
        given: null,
        models: null,
        effort: null,
        creatorId: scout.id,
        chain: [scout.id, lead.id, ACCOUNTS.person],
        budget: 4 * USD,
        budgetId: scout.id,
      }),
    });
    expect(made.status).toBe(201);
    const everyone = [...all, { id: NEVER, token: "" }];
    expect(await walks(lead, everyone, 20)).toBe(true);
    await settle(everyone);
    expect(await canSpend(everyone)).toBe(10);
  });

  it.each([
    ["one", "scout", "deep"],
    ["the lead", "lead", "relay"],
  ] as const)(
    "takes back what %s handed on before it was asked, though it lands after the one it's for has answered",
    async (_who, giver, given) => {
      const t = await team();
      const { lead, all } = t;
      const from = t[giver];
      const to = t[given];
      const entry = Ledger.moneyEntry({
        id: "give:late",
        kind: "transfer",
        at: Date.now(),
        microUsd: 2 * USD,
        agentId: to.id,
        byId: from.id,
      });
      // As giveHere writes it, with its landing an hour off: it didn't answer.
      await within(from.id, (c) => {
        c.storage.transactionSync(() => {
          LedgerSql.append(c, {
            ...entry,
            microUsd: -entry.microUsd,
            otherId: to.id,
          });
          QueueSql.enqueue(
            c.sql,
            {
              type: "budget/land",
              to: to.id,
              entry: { ...entry, otherId: from.id },
            },
            { priority: 1, scheduled: Date.now() + 3_600_000 },
          );
        });
      });
      await presses(lead, 10);
      const hasAnswered = () =>
        within(
          lead.id,
          (c) =>
            GatherSql.selectMember(c.sql, lead.id, to.id)?.state === "took",
        );
      for (let i = 0; i < 12 && !(await hasAnswered()); i++) {
        // The walk alone: not what the lead itself has on its way.
        await within(lead.id, async (c) => {
          c.sql.exec("UPDATE BudgetGatherMember SET dueAt = 0");
          await GatherOps.step(c);
        });
        await turn(to.id);
      }
      expect(await hasAnswered()).toBe(true);
      expect(await walks(lead, all, 20)).toBe(true);
      await settle(all);
      expect(await canSpend(all)).toBe(10);
    },
  );

  it("brings back what one seven below had, though each on the way was just asked too", async () => {
    let maker = madeOf(
      await as("person", ACCOUNTS.person, "POST", "/agents", asked("top", 100)),
    );
    const all = [maker];
    for (let i = 1; i <= 7; i++) {
      maker = await makes(maker, "deep-" + String(i), 100 - i * 10);
      all.push(maker);
    }
    const [lead] = all;
    if (lead === undefined) throw new Error("no lead");
    await settle(all);
    await presses(lead, 10);
    // Each run of a queue is one try: the last one's needs two to get to the top, and not one of them a spend.
    expect(await walks(lead, all, 12)).toBe(true);
    await settle(all);
    expect(await canSpend(all)).toBe(10);
  });

  it("counts as spent only what was, though one's money is back late and the one below it is quick", async () => {
    const { lead, scout, relay, deep, plain, all } = await team();
    for (const [{ id }, dollars] of [
      [scout, 4],
      [deep, 3],
      [relay, 6],
    ] as const)
      await within(id, (c) => {
        Money.spent(c, dollars * USD);
      });
    await presses(lead, 10);
    // Scout's queue doesn't run yet: what it gave back is still on its way.
    for (let i = 0; i < 6; i++)
      for (const { id } of [lead, deep, relay, plain]) await turn(id);
    await settle(all);
    expect(await stateOf(lead.id)).toMatchObject({
      budget: 23 * USD,
      spent: 13 * USD,
      allotted: 0,
    });
  });

  it("sets the number without what never comes back, and tells whoever pressed how much that is", async () => {
    const { lead, scout, all } = await team();
    await setsAside(scout);
    await presses(lead, 10);
    // They've heard that it takes long. The next one says so again.
    await within(lead.id, (c) => {
      GatherSql.setLate(c.sql, lead.id, true);
    });
    // Nobody makes it, and nobody says it wasn't made.
    expect(await walks(lead, all, 40)).toBe(true);
    await settle(all);
    expect(await canSpend(all)).toBe(10);
    expect(
      (await sentTo(env.InboxDomain, "i" + String(ACCOUNTS.person)))
        .filter(({ path }) => path === "/deliver")
        .map(({ body }) => field(body, "subject", "title")),
    ).toContain(
      "mona/lead and everyone under it may spend $10.00 more, and up to $4.00 on top: it was handed to one of them and couldn't be taken back",
    );
    expect(
      await within(lead.id, (c) => GatherSql.select(c.sql, lead.id)),
    ).toMatchObject({ phase: "short", late: false });
    // It can be read until the budget is set again.
    const without = async () =>
      field(
        (await as("person", lead.id, "GET", "/budget")).body,
        "gatheredWithout",
      );
    expect(await without()).toEqual({
      microUsd: 4 * USD,
      agents: 1,
      login: null,
    });
    await as("person", lead.id, "PUT", "/budget", {
      budget: 200 * USD,
      was: (await stateOf(lead.id)).budget,
    });
    expect(await without()).toBeUndefined();
  });

  it("answers an undo that's sent again, its answer lost, with how the budget stands", async () => {
    const { lead, scout, all } = await team();
    const { budget } = await stateOf(scout.id);
    await as("person", scout.id, "PUT", "/budget", {
      budget: null,
      was: budget,
    });
    await settle(all);
    expect(await setsAside(scout)).toBe(lead.id);
    const entry = Ledger.moneyEntry({
      id: "undo:" + String(NEVER),
      kind: "close",
      at: Date.now(),
      microUsd: 0,
      agentId: NEVER,
      byId: scout.id,
    });
    for (let i = 0; i < 2; i++) {
      const landed = await stub(lead.id).fetch("https://auth/budget/land", {
        method: "POST",
        headers: {
          Authorization:
            "Bearer " +
            (await serviceSeal("auth", "budget", { for: scout.id })),
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ entry, undoes: "open:" + String(NEVER) }),
      });
      expect(landed.status).toBe(200);
      expect((await stateOf(lead.id)).allotted).toBe(20 * USD);
    }
  });

  it("asks the same few at a time however wide the team is", async () => {
    expect((await construct("agent")).status).toBe(201);
    const wide = { id: ACCOUNTS.agent, token: "" };
    await as("person", wide.id, "POST", "/budget/fund", { amount: 50 * USD });
    await within(wide.id, (c) => {
      for (let i = 0; i < 300; i++)
        TreeSql.insertChild(c.sql, 2_000_000_000 + i, 1);
    });
    const top = await countRowsAt("agent");
    expect(await presses(wide, 1)).toMatchObject({ status: 200 });
    expectWithinRoute("PUT /budget", top(), 300);
    await as("person", wide.id, "GET", "/budget");
    expectWithinRoute("GET /budget", top(), 300);
    expect(GatherOps.STEP_COST).toBe(Gather.STEP_PAGE);
    // None of them was ever made: each is let go, STEP_PAGE a step, and the number is set.
    const waiting = () =>
      within(wide.id, (c) => GatherSql.view(c.sql, wide.id)?.waiting ?? 0);
    expect(await waiting()).toBe(300);
    await within(wide.id, (c) => GatherOps.step(c));
    expect(await waiting()).toBe(300 - Gather.STEP_PAGE);
    await settle([wide]);
    expect(
      await within(wide.id, (c) => QueueSql.pending(c.sql, "budget/land")),
    ).toBe(false);
    expect(await canSpend([wide])).toBe(1);
  });

  it("forgets what the number was set without when a person sets the budget while they're still being told", async () => {
    const { lead, scout, all } = await team();
    await setsAside(scout);
    await presses(lead, 10);
    const phase = () =>
      within(lead.id, (c) => GatherSql.select(c.sql, lead.id)?.phase);
    for (let i = 0; i < 60 && (await phase()) === "take"; i++) {
      for (const { id } of all) if (id !== lead.id) await turn(id);
      // One step at a time: a run of the queue would go on to the end.
      await within(lead.id, async (c) => {
        c.sql.exec("UPDATE BudgetGatherMember SET dueAt = 0");
        await GatherOps.step(c);
      });
    }
    expect(
      await within(lead.id, (c) => GatherSql.select(c.sql, lead.id)?.phase),
    ).toBe("tell");
    const r = await as("person", lead.id, "PUT", "/budget", {
      budget: 200 * USD,
      was: (await stateOf(lead.id)).budget,
    });
    expect(r.body).toMatchObject({ set: true });
    await settle(all);
    expect(
      await within(lead.id, (c) =>
        c.sql.exec("SELECT phase, short FROM BudgetGather").toArray(),
      ),
    ).toEqual([]);
  });

  it("says that it's taking long at the next press too, though the last one was late", async () => {
    const { lead, scout, all } = await team();
    await setsAside(scout);
    await presses(lead, 10);
    await within(lead.id, (c) => {
      GatherSql.setLate(c.sql, lead.id, true);
    });
    expect(await walks(lead, all, 40)).toBe(true);
    await settle(all);
    await presses(lead, 7);
    expect(
      await within(lead.id, (c) => GatherSql.select(c.sql, lead.id)?.late),
    ).toBe(false);
  });

  it("sets one number, the lead's, though one under it was asked for its own and is still at it", async () => {
    const { lead, scout, all } = await team();
    await presses(scout, 10);
    await presses(lead, 10);
    expect(await walks(lead, all, 40)).toBe(true);
    await settle(all);
    expect([
      await canSpend(all),
      await within(scout.id, (c) => LedgerSql.booksOf(c).limited),
    ]).toEqual([10, false]);
  });

  it("ends the walk of one whose budget the lead's has just taken, late or not", async () => {
    const { lead, scout, all } = await team();
    await presses(scout, 10);
    await within(scout.id, (c) => {
      GatherSql.setLate(c.sql, scout.id, true);
    });
    await presses(lead, 10);
    await turn(lead.id);
    expect(
      await within(scout.id, (c) => [
        GatherSql.isTaking(c.sql, scout.id),
        LedgerSql.from(c),
      ]),
    ).toEqual([false, lead.id]);
    await settle(all);
    expect(await canSpend(all)).toBe(10);
  });

  it("ends the walk of one that had no budget of its own when it was asked for", async () => {
    const { lead, scout, all } = await team();
    await as("person", scout.id, "PUT", "/budget", {
      budget: null,
      was: (await stateOf(scout.id)).budget,
    });
    await settle(all);
    expect(await presses(scout, 10)).toMatchObject({ body: { set: true } });
    await presses(lead, 10);
    await turn(lead.id);
    await settle(all);
    expect(await canSpend(all)).toBe(10);
  });
});

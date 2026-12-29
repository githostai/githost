// Spend (V9) beyond its fixtures: what's spent written once to the one budget an agent spends from, a
// budget used up once and funded back, handed on down the tree and returned, its ledger paged; and each
// route's calls counted against its row in routes.ts.
import { FOUND_RETRIES } from "@githost/directory/d1";
import { TELL_STUCK_COST } from "@githost/directory/stuck";
import { reads } from "@githost/directory/d1";
import type { DurableObjectNamespace } from "@cloudflare/workers-types";
import { getAuthClaims, importIssuerKeys } from "@githost/lib/claims";
import { importSigningKey, signClaims } from "@githost/lib/claims-sign";
import {
  env,
  runDurableObjectAlarm,
  runInDurableObject,
} from "cloudflare:test";
import { describe, expect, inject, it, vi } from "vitest";
import * as Account from "../../src/account/account.ts";
import { AccountDomain } from "../../src/account/account-domain.ts";
import * as Transcript from "../../src/transcript/transcript.ts";
import * as AccountSql from "../../src/account/account-sql.ts";
import * as BudgetOps from "../../src/budget/budget-ops.ts";
import * as BudgetMoneyOps from "../../src/budget/budget-money-ops.ts";
import * as BudgetSpendOps from "../../src/budget/budget-spend-ops.ts";
import * as BudgetToldOps from "../../src/budget/budget-told-ops.ts";
import * as Queue from "@githost/lib/queue";
import * as QueueSql from "@githost/lib/queue-sql";
import * as Budget from "../../src/budget/budget.ts";
import * as Ledger from "../../src/budget/ledger.ts";
import * as LedgerSql from "../../src/budget/ledger-sql.ts";
import type { Env } from "../../src/cloudflare.ts";
import type { Caller } from "../../src/route-guard.ts";
import {
  ACCOUNT_ROUTES,
  ALARM_BUDGETS,
  maxSubrequests,
} from "../../src/routes.ts";
import * as AccountActor from "../../src/account/account-actor.ts";
import { maxCost } from "@githost/lib/queue-ops";
import type * as Session from "../../src/session/session.ts";
import * as SessionSql from "../../src/session/session-sql.ts";
import * as UsageCauseOps from "../../src/usage/usage-cause-ops.ts";
import * as UsageGoalOps from "../../src/usage/usage-goal-ops.ts";
import { HttpError } from "@githost/lib/http-error";
import * as UsageOps from "../../src/usage/usage-ops.ts";
import { callsWithin, expectWithin, spentBy } from "./rows-spent.ts";
import * as Money from "./money.ts";
import { countRowsAt, expectWithinRoute, type Rows } from "./rows-at.ts";
import { SESSION_FIXTURES } from "../fixtures/session.ts";
import {
  ACCOUNTS,
  type Account as FixtureAccount,
} from "../fixtures/fixture.ts";
import {
  construct,
  makeWorld,
  principalSeal,
  rawToken,
  sentTo,
  serviceSeal,
  setChain,
  setMembers,
  stubOf,
} from "./replay.ts";
import { turnId } from "../../../../packages/lib/test/turn-id.ts";

/**
 * The world: the agent, its person owner, a stranger and an administrator; the agent's session
 * `s1` live on the person's runner, so its reports count.
 */
async function world(): Promise<void> {
  await makeWorld(SESSION_FIXTURES.usageGoalsStranger);
  const made = await construct("person");
  if (made.status !== 201) throw new Error(await made.text());
  await inAgent(ACCOUNTS.agent, (context) => {
    SessionSql.insert(
      context.sql,
      {
        accountId: ACCOUNTS.agent,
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
  });
}

/** The agent's compact state, as a session's move would leave it: its one session, in that state. */
function standsAs(
  { sql }: Account.Context,
  compact: { state: "asleep" | "running"; since: number; session: string },
): void {
  const ref = { accountId: ACCOUNTS.agent, id: compact.session };
  if (SessionSql.select(sql, ref) === undefined)
    SessionSql.insert(
      sql,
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
      compact.since,
    );
  sql
    .exec(
      "UPDATE Session SET state = ?, since = ? WHERE accountId = ? AND id = ? RETURNING id",
      compact.state,
      compact.since,
      ref.accountId,
      ref.id,
    )
    .toArray();
}

/** A call to one of the world's Accounts as `as`, answered as status and JSON. */
async function call(
  account: number,
  as: string,
  method: string,
  path: string,
  body: unknown,
): Promise<{ status: number; body: unknown }> {
  const response = await env.AccountDomain.getByName(
    Account.objectName({ accountId: account }),
  ).fetch("https://auth" + path, {
    method,
    headers: {
      Authorization: "Bearer " + as,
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

/** A matcher, typed (vitest types it `any`). */
const anyNumber: unknown = expect.any(Number);

const seal = (as: FixtureAccount): Promise<string> =>
  principalSeal(as, "session");

/** One turn on claude-opus-5-5: 4 micro-dollars an input token, 20 an output one. */
const turn = (id: string, at: number, output: number): Session.Turn => ({
  // One not named as the plugin names them is a writer's first.
  turn: id.includes(".") ? id : turnId(id),
  state: "working",
  at,
  usage: [
    {
      model: "claude-opus-5-5",
      input: 0,
      output,
      cacheCreation: 0,
      cacheRead: 0,
      cacheCreation1h: 0,
    },
  ],
});

async function report(
  turns: readonly Session.Turn[],
  session = "s1",
): Promise<{ status: number; body: unknown }> {
  return await call(
    ACCOUNTS.agent,
    await seal("agent"),
    "POST",
    "/session/usage",
    {
      session,
      turns,
    },
  );
}

/** The agent's budget as a person's fund left it. */
async function funded(budget: number): Promise<void> {
  const answer = await call(
    ACCOUNTS.agent,
    await seal("person"),
    "POST",
    "/budget/fund",
    { amount: budget },
  );
  expect(answer.status).toBe(200);
}

function inAgent<R>(
  id: number,
  run: (context: Account.Context) => R | Promise<R>,
): Promise<R> {
  return runInDurableObject(
    env.AccountDomain.getByName(Account.objectName({ accountId: id })),
    async (instance) => {
      if (!(instance instanceof AccountDomain))
        throw new Error("not an Account");
      const context = instance.initContext(
        reads(env.directory),
        reads(env.signin),
      );
      if (context === undefined) throw new Error("not constructed");
      return await run(context);
    },
  );
}

/** Run `id`'s queued messages of `types` now, and what they queue, until none is left. */
async function runs(id: number, ...types: readonly string[]): Promise<void> {
  const stub = env.AccountDomain.getByName(
    Account.objectName({ accountId: id }),
  );
  for (let i = 0; i < 20; i++) {
    const left = await runInDurableObject(stub, async (_instance, state) => {
      const { sql } = state.storage;
      if (
        sql
          .exec<{ n: number }>(
            "SELECT count(*) AS n FROM sqlite_master WHERE name = 'actor_queue'",
          )
          .one().n === 0
      )
        return 0;
      const due = sql
        .exec(
          "UPDATE actor_queue SET scheduled = 0 WHERE type IN (" +
            types.map(() => "?").join(", ") +
            ") RETURNING messageId",
          ...types,
        )
        .toArray().length;
      if (due > 0) await state.storage.setAlarm(Date.now());
      return due;
    });
    if (left === 0) return;
    await runDurableObjectAlarm(stub);
  }
  throw new Error("it never settles");
}

/** What `id` is to be told of its budget, told. */
const told = (id: number): Promise<void> => runs(id, "budget/tell");

/** An agent's ledger, newest first, as a page reads it. */
const ledgerOf = async (id: number): Promise<readonly Budget.Line[]> =>
  await inAgent(id, (context) => {
    // The open days, then each closed day from the close before it, as the page reads them.
    let books = LedgerSql.booksOf(context);
    const lines = Ledger.linesOf(books).toReversed();
    while (books.until > 0) {
      books = LedgerSql.booksBefore(context, books.until);
      lines.push(...Ledger.linesOf(books).toReversed());
    }
    return lines;
  });

/** An agent's budget as its person reads it. */
const budgetOf = async (id: number): Promise<unknown> =>
  (await call(id, await seal("person"), "GET", "/budget", null)).body;

/** An agent's own ledger, added up. */
const stateOf = async (id: number): Promise<Budget.State> =>
  await inAgent(id, (context) => Ledger.stateOf(LedgerSql.booksOf(context)));

/** `id` spends `microUsd`, from whichever budget it spends from; how that one stands after it. */
const spendMicros = async (
  id: number,
  microUsd: number,
  session = "s1",
): Promise<Budget.Standing> =>
  await inAgent(id, async (context) => {
    const { accountId } = context.entity;
    return await BudgetSpendOps.spend(
      context,
      "test",
      [
        {
          ...Ledger.moneyEntry({
            id: "call:" + crypto.randomUUID(),
            kind: "open",
            at: Date.now(),
            microUsd: -microUsd,
            agentId: accountId,
          }),
          kind: "spend",
          session,
          model: "claude-opus-5-5",
        },
      ],
      null,
    );
  });

/** A person gives `id` a budget of its own, without a word to it. */
const given = async (id: number, dollars: number): Promise<void> => {
  await inAgent(id, (context) =>
    context.storage.transactionSync(() => {
      BudgetMoneyOps.receive(
        context,
        Ledger.moneyEntry({
          id: "fund:" + crypto.randomUUID(),
          kind: "transfer",
          at: Date.now(),
          microUsd: dollars * 1e6,
          agentId: id,
          byId: ACCOUNTS.person,
        }),
        Date.now(),
      );
    }),
  );
};

/** `id` retires: its budget closes, and what that set off lands. */
const retires = async (id: number, lands = true): Promise<void> => {
  await runInDurableObject(
    env.AccountDomain.getByName(Account.objectName({ accountId: id })),
    (instance, state) => {
      if (!(instance instanceof AccountDomain))
        throw new Error("not an Account");
      const context = instance.initContext(
        reads(env.directory),
        reads(env.signin),
      );
      if (context === undefined) throw new Error("not constructed");
      const now = Date.now();
      state.storage.transactionSync(() => {
        BudgetMoneyOps.close(context, ACCOUNTS.person, now);
        AccountSql.update(state.storage.sql, { accountId: id, retiredAt: now });
      });
      instance.context = undefined;
    },
  );
  if (lands) await runs(id, "budget/land");
};

/** `id`'s budget answers 503, as an object that isn't set up does, until what it answers is called. */
const unreached = async (id: number): Promise<() => Promise<void>> => {
  const from = await inAgent(id, (context) =>
    context.sql
      .exec<{ since: number; budgetId: number }>(
        "DELETE FROM SpendsFrom RETURNING since, budgetId",
      )
      .toArray(),
  );
  return async () => {
    await inAgent(id, (context) => {
      for (const { since, budgetId } of from)
        context.sql.exec(
          "INSERT INTO SpendsFrom (accountId, since, budgetId) VALUES (?, ?, ?)",
          id,
          since,
          budgetId,
        );
    });
  };
};

async function deliveries(id: number): Promise<unknown[]> {
  await told(id);
  // As an Inbox takes them: one told twice, by its event, is heard once.
  const heard = new Map<unknown, unknown>();
  for (const { path, body } of await sentTo(
    env.InboxDomain,
    "i" + String(id),
  )) {
    const event = field(body, "event");
    if (path === "/deliver" && !heard.has(event)) heard.set(event, body);
  }
  return [...heard.values()];
}

/** A child agent of the world's agent (or of `creatorId`), made afresh at `id`. */
async function child(
  id: number,
  creatorId: number,
  above: readonly number[] = [],
): Promise<void> {
  for (const stub of [
    env.AccountDomain.getByName(Account.objectName({ accountId: id })),
    env.InboxDomain.getByName("i" + String(id)),
  ])
    await runInDurableObject(stub, async (instance, state) => {
      await state.storage.deleteAll();
      if (instance instanceof AccountDomain) {
        instance.context = undefined;
        instance.schema.forget();
      }
    });
  const body: Account.CreateBody = {
    accountId: id,
    login: "mona/child" + String(id),
    type: "Bot",
    name: "child",
    ownerId: ACCOUNTS.person,
    mayStart: true,
    given: null,
    models: null,
    effort: null,
    creatorId,
    chain:
      creatorId === ACCOUNTS.person
        ? [ACCOUNTS.person]
        : [creatorId, ...above, ACCOUNTS.person],
  };
  const made = await call(
    id,
    await serviceSeal("auth", "create", { for: id }),
    "POST",
    "/",
    body,
  );
  expect(made.status).toBe(201);
}

function field(value: unknown, ...path: string[]): unknown {
  let at: unknown = value;
  for (const key of path)
    at =
      typeof at === "object" && at !== null ? Reflect.get(at, key) : undefined;
  return at;
}

describe("usage", () => {
  it("records each turn once: a retried report counts once and answers the same", async () => {
    await world();
    const first = await report([turn("t1", 1, 10), turn("t2", 2, 5)]);
    const again = await report([turn("t1", 1, 10), turn("t2", 2, 5)]);
    expect(first).toEqual(again);
    expect(field(first.body, "budget", "spent")).toBe(300);
    expect(await ledgerOf(ACCOUNTS.agent)).toMatchObject([
      { kind: "spend", amount: 300, session: "s1", output: 15 },
    ]);
    const rows = await inAgent(ACCOUNTS.agent, (context) =>
      context.sql.exec("SELECT microUsd, at, lastAt FROM Ledger").toArray(),
    );
    // One entry, however many calls: 2 rows a call.
    expect(rows).toMatchObject([{ microUsd: -300 }]);
  });

  it("keeps what it used and spent by day and model, its helpers' with its own", async () => {
    await world();
    await funded(10_000_000);
    const now = Date.now();
    const today = Ledger.dayOf(now);
    // Earlier today, or just now at midnight; and one a day before that, which closes into its day.
    const two = turn("day-2", now, 500);
    const [used] = two.usage;
    if (used === undefined) throw new Error("no usage");
    await report([
      {
        ...two,
        usage: [
          { ...used, input: 10, cacheCreation: 20, cacheRead: 30 },
          { ...used, output: 2_000 },
        ],
      },
      // A clock that's years off counts today.
      turn("day-3", 5, 100),
    ]);
    const yesterday = Ledger.dayOf(now - Ledger.DAY_MS);
    await inAgent(ACCOUNTS.agent, (context) => {
      context.storage.transactionSync(() =>
        LedgerSql.append(context, {
          ...Ledger.moneyEntry({
            id: "day:one",
            kind: "open",
            at: now - Ledger.DAY_MS,
            microUsd: -20_000,
            agentId: ACCOUNTS.agent,
          }),
          kind: "spend",
          model: "claude-opus-5-5",
          output: 1_000,
        }),
      );
    });
    const answer = await call(
      ACCOUNTS.agent,
      await seal("person"),
      "GET",
      "/usage/days?days=2",
      null,
    );
    expect(answer.status).toBe(200);
    const model = "claude-opus-5-5";
    expect(answer.body).toEqual({
      days: [
        {
          day: today,
          microUsd: 52_000 + 40 + 100 + 6,
          models: [{ model, uncached: 30, cached: 30, output: 2_600 }],
        },
        {
          day: yesterday,
          microUsd: 20_000,
          models: [{ model, uncached: 0, cached: 0, output: 1_000 }],
        },
      ],
    });
    const stranger = await call(
      ACCOUNTS.agent,
      await seal("stranger"),
      "GET",
      "/usage/days",
      null,
    );
    expect(stranger.status).toBe(403);
  });

  it("closes days gone by, and nothing a page reads changes", async () => {
    await world();
    await funded(10_000_000);
    const now = Date.now();
    const old = now - 4 * Ledger.DAY_MS;
    const spend = (id: string, at: number, goal: string | null) =>
      inAgent(ACCOUNTS.agent, (context) => {
        context.storage.transactionSync(() =>
          LedgerSql.append(context, {
            ...Ledger.moneyEntry({
              id,
              kind: "open",
              at,
              microUsd: -20,
              agentId: ACCOUNTS.agent,
            }),
            kind: "spend",
            session: "s1",
            goal,
            model: "claude-opus-5-5",
            output: 1,
          }),
        );
      });
    for (let i = 0; i < 5; i++) await spend("call:" + String(i), old + i, null);
    await spend("call:goal", old + 9, "mona/notes#7");
    await spend("call:new", now, null);
    const read = async () => ({
      ledger: await ledgerOf(ACCOUNTS.agent),
      state: await stateOf(ACCOUNTS.agent),
      days: (
        await call(
          ACCOUNTS.agent,
          await seal("person"),
          "GET",
          "/usage/days",
          null,
        )
      ).body,
      goals: (
        await call(
          ACCOUNTS.agent,
          await seal("person"),
          "GET",
          "/usage/goals",
          null,
        )
      ).body,
    });
    const spends = () =>
      inAgent(ACCOUNTS.agent, (context) =>
        context.sql
          .exec<{ id: string }>(
            "SELECT id FROM Ledger WHERE kind = 'spend' ORDER BY id",
          )
          .toArray()
          .map((r) => r.id),
      );
    const before = await read();
    expect(await spends()).toHaveLength(7);
    // The next spend finds them old, and queues the closing.
    await inAgent(ACCOUNTS.agent, (context) =>
      BudgetSpendOps.spend(
        context,
        "test",
        [
          {
            ...Ledger.moneyEntry({
              id: "call:none",
              kind: "open",
              at: now,
              microUsd: 0,
              agentId: ACCOUNTS.agent,
            }),
            kind: "spend",
            session: "s1",
            model: "claude-opus-5-5",
          },
        ],
        null,
      ),
    );
    await runs(ACCOUNTS.agent, "budget/close");
    // The entries stay as they were: a closed day is carried, not rewritten.
    expect(await spends()).toHaveLength(8);
    expect(await read()).toEqual(before);
    // The old day is closed too: what comes for it after counts on the days still open.
    const until = await inAgent(
      ACCOUNTS.agent,
      (context) => LedgerSql.booksOf(context).until,
    );
    expect(until).toBe((Math.floor(old / Ledger.DAY_MS) + 1) * Ledger.DAY_MS);
    await spend("call:late", old + 20, null);
    expect((await stateOf(ACCOUNTS.agent)).spent).toBe(8 * 20);
    expect(
      await inAgent(ACCOUNTS.agent, (context) =>
        context.sql
          .exec<{ at: number }>("SELECT at FROM Ledger WHERE id = 'call:late'")
          .one(),
      ),
    ).toEqual({ at: until });
  });

  /** Rows a wake reads to add up the ledger: as if the object had just woken. */
  const wakeRows = async (): Promise<number> =>
    await inAgent(ACCOUNTS.agent, async (context) => {
      context.sql.exec("UPDATE SpendTold SET rev = rev + 1");
      return (await spentBy(context, (c) => LedgerSql.booksOf(c))).read;
    });

  /** `days` closed days back from four days ago, a spend a day on each of `goals`, and three today. */
  async function aged(
    days: number,
    goals: number,
  ): Promise<{ wake: number; days: Rows; goals: Rows }> {
    await world();
    await funded(100_000_000);
    const now = Date.now();
    const spend = (id: string, at: number, goal: string | null) =>
      inAgent(ACCOUNTS.agent, (context) => {
        context.storage.transactionSync(() =>
          LedgerSql.append(context, {
            ...Ledger.moneyEntry({
              id,
              kind: "open",
              at,
              microUsd: -20,
              agentId: ACCOUNTS.agent,
            }),
            kind: "spend",
            session: "s" + String(at % 3),
            goal,
            rule: goal === null ? null : "rule:1:push:" + goal,
            model: "claude-opus-5-5",
            output: 1,
          }),
        );
      });
    for (let d = 0; d < days; d++)
      for (let g = 0; g < goals; g++)
        await spend(
          "day:" + String(d) + ":" + String(g),
          now - (4 + d) * Ledger.DAY_MS + g,
          "mona/notes#" + String(g),
        );
    for (let i = 0; i < 3; i++)
      await spend("call:now:" + String(i), now - i, "mona/notes#0");
    const before = {
      state: await stateOf(ACCOUNTS.agent),
      ledger: await ledgerOf(ACCOUNTS.agent),
    };
    await inAgent(ACCOUNTS.agent, async (context) => {
      const closing = { more: true };
      while (closing.more)
        expectWithin(
          "budget/close",
          await spentBy(context, (c) => {
            closing.more = LedgerSql.closeDay(
              c,
              BudgetSpendOps.closesBefore(now),
            );
          }),
        );
    });
    const closes = await inAgent(
      ACCOUNTS.agent,
      (context) =>
        context.sql
          .exec<{ n: number }>("SELECT count(*) AS n FROM LedgerClose")
          .one().n,
    );
    expect(closes).toBe(days);
    // Nothing a page reads changes, and what an agent spent on a goal or a rule is all there.
    expect({
      state: await stateOf(ACCOUNTS.agent),
      ledger: await ledgerOf(ACCOUNTS.agent),
    }).toEqual(before);
    const spent = 20 * (days * goals + 3);
    expect(before.state.spent).toBe(spent);
    await inAgent(ACCOUNTS.agent, (context) => {
      expect(
        BudgetSpendOps.standingHere(context, ACCOUNTS.agent).used.microUsd,
      ).toBe(spent);
      expect(
        LedgerSql.usedOn(context, ACCOUNTS.agent, "goal", "mona/notes#0")
          ?.microUsd,
      ).toBe(20 * (days + 3));
      expect(
        LedgerSql.usedOn(
          context,
          ACCOUNTS.agent,
          "rule",
          "rule:1:push:mona/notes#0",
        )?.microUsd,
      ).toBe(20 * (days + 3));
    });
    const goalsSaid = (
      await call(
        ACCOUNTS.agent,
        await seal("person"),
        "GET",
        "/usage/goals",
        null,
      )
    ).body as Session.Goals;
    expect(goalsSaid.total).toBe(spent);
    // A session's spend is carried too, and the questions a carry can't answer are refused.
    const bySession = await inAgent(ACCOUNTS.agent, (context) =>
      BudgetSpendOps.usedOf(context, "test", {
        by: "session",
        sessions: ["s0", "s1", "s2"],
      }),
    );
    expect(bySession.reduce((sum, u) => sum + u.microUsd, 0)).toBe(spent);
    for (const q of [
      "by=goal&since=2026-01-01",
      "by=day&sessions=s1",
      "by=session",
      "by=total&sessions=s1&since=2026-01-01",
    ])
      expect(
        () =>
          BudgetSpendOps.parseUsed(
            new URLSearchParams("agentId=" + String(ACCOUNTS.agent) + "&" + q),
          ),
        q,
      ).toThrow(/by=session names its sessions/);
    // What a page of days or goals reads, each from a cold wake: a carried row for each day or goal
    // it shows, past what the open days hold.
    const read = async (
      path: string,
    ): Promise<Rows & { readonly body: unknown }> => {
      await inAgent(ACCOUNTS.agent, (context) => {
        context.sql.exec("UPDATE SpendTold SET rev = rev + 1");
      });
      const count = await countRowsAt("agent");
      const said = await call(
        ACCOUNTS.agent,
        await seal("person"),
        "GET",
        path,
        null,
      );
      expect(said.status, path).toBe(200);
      return { ...count(), body: said.body };
    };
    const daysRead = await read("/usage/days?days=92");
    // Each day shown, a row for each model (UsageOps.getDays counts them).
    expectWithinRoute(
      "GET /usage/days",
      daysRead,
      (daysRead.body as Session.Days).days.reduce(
        (n, d) => n + Math.max(1, d.models.length),
        0,
      ),
    );
    const goalsRead = await read("/usage/goals?limit=50");
    expectWithinRoute("GET /usage/goals", goalsRead);
    // What telling a goal's repository and a rule's reads: the goal's or rule's carried sum alone.
    const told = async (
      type: "usage/goal" | "usage/cause",
      tell: (context: Account.Context) => Promise<void>,
    ): Promise<void> => {
      const rows = await inAgent(ACCOUNTS.agent, async (context) => {
        context.sql.exec("UPDATE SpendTold SET rev = rev + 1");
        return await spentBy(context, tell);
      });
      console.log(
        "ROWS " +
          type +
          ": " +
          String(rows.read) +
          " R, " +
          String(rows.written) +
          " W",
      );
      expectWithin(type, rows);
    };
    await told("usage/goal", (context) =>
      UsageGoalOps.tellGoal(context, {
        type: "usage/goal",
        goal: "mona/notes#0",
        agentId: ACCOUNTS.agent,
        chain: [ACCOUNTS.person],
      }),
    );
    await told("usage/cause", (context) =>
      UsageCauseOps.tellCause(context, {
        type: "usage/cause",
        rule: "rule:1:push:mona/notes#0",
        agentId: ACCOUNTS.agent,
      }),
    );
    return { wake: await wakeRows(), days: daysRead, goals: goalsRead };
  }

  let fresh = 0;
  it("closes each day no spend can still come into, and a wake reads the open days alone", async () => {
    fresh = (await aged(1, 1)).wake;
  });

  it("reads as much on a wake however many days and goals are closed", async () => {
    expect(fresh).toBeGreaterThan(0);
    expect((await aged(30, 6)).wake).toBe(fresh);
  });

  it("counts a writer's turn once, however late it's told again, and of a report only what's new (#541)", async () => {
    await world();
    // From its own budget: what it counts there, it counts by itself.
    await funded(10_000_000);
    const spent = async (): Promise<number> =>
      (
        await inAgent(ACCOUNTS.agent, (context) =>
          BudgetSpendOps.standingHere(context, ACCOUNTS.agent),
        )
      ).used.microUsd;
    const w = (n: number): string => "w-RITER_0123." + String(n);
    expect((await report([turn(w(1), 1, 1)])).status).toBe(200);
    const once = await spent();
    expect(once).toBeGreaterThan(0);
    // Many reports later.
    for (let b = 0; b < 6; b++)
      expect(
        (
          await report(
            Array.from({ length: 20 }, (_, i) => turn(w(2 + 20 * b + i), 2, 1)),
          )
        ).status,
      ).toBe(200);
    expect(await spent()).toBe(121 * once);
    // The plugin sends again what it didn't hear an answer to, maybe days later.
    expect((await report([turn(w(1), 1, 1)])).status).toBe(200);
    expect(await spent()).toBe(121 * once);
    // Counted but not heard, then sent with what came after: only that counts.
    expect(
      (
        await report([
          turn(w(120), 3, 1),
          turn(w(121), 3, 1),
          turn(w(122), 3, 1),
        ])
      ).status,
    ).toBe(200);
    expect(await spent()).toBe(122 * once);
    // Another process on the same session counts from its own start.
    expect((await report([turn("other_writer.1", 4, 1)])).status).toBe(200);
    expect(await spent()).toBe(123 * once);
  });

  it("refuses a report with a turn no writer numbered, as a plugin too old for that sends, and counts none of it (#695)", async () => {
    await world();
    await funded(10_000_000);
    const spent = async (): Promise<number> =>
      (
        await inAgent(ACCOUNTS.agent, (context) =>
          BudgetSpendOps.standingHere(context, ACCOUNTS.agent),
        )
      ).used.microUsd;
    for (const id of [
      crypto.randomUUID(),
      "",
      "w-RITER_0123",
      "w-RITER_0123.0",
      "short.1",
    ]) {
      const old = await report([
        turn("w-RITER_0123.1", 1, 1),
        { ...turn("x", 2, 1), turn: id },
      ]);
      expect(old.status, id).toBe(422);
      expect(JSON.stringify(old.body)).toContain("update it");
    }
    expect(await spent()).toBe(0);
    // What was refused with it is counted once it's told by itself.
    expect((await report([turn("w-RITER_0123.1", 1, 1)])).status).toBe(200);
    expect(await spent()).toBeGreaterThan(0);
  });

  it("counts a queued spend once when the queue runs it again, however many turns were counted between (#695)", async () => {
    await world();
    await funded(10_000_000);
    const queued = {
      type: "budget/spend",
      budgetId: null,
      entries: [
        {
          ...Ledger.moneyEntry({
            id: "call:queued:m",
            kind: "open",
            at: Date.now(),
            microUsd: -7,
            agentId: ACCOUNTS.agent,
          }),
          kind: "spend",
          model: "claude-opus-5-5",
        },
      ],
    } as const;
    const run = (): Promise<number> =>
      inAgent(ACCOUNTS.agent, (context) => {
        BudgetSpendOps.receiveSpend(context, queued);
        return BudgetSpendOps.standingHere(context, ACCOUNTS.agent).used
          .microUsd;
      });
    expect(await run()).toBe(7);
    for (let b = 0; b < 5; b++)
      await report(
        Array.from({ length: 20 }, (_, i) =>
          turn("w-RITER_0123." + String(1 + 20 * b + i), 1, 1),
        ),
      );
    // 100 turns of 20 micro-dollars, and the 7 once.
    expect(await run()).toBe(2007);
  });

  it("counts one report of a writer's at a time: one sent again while the first waits is told to wait (#541)", async () => {
    await world();
    const turns = Array.from({ length: 20 }, (_, i) =>
      turn("concurrent_w." + String(1 + i), 1, 1),
    );
    const outcomes: unknown[] = [];
    await counted(
      ACCOUNTS.agent,
      await callerOf(await seal("agent")),
      async (access) => {
        const send = () =>
          UsageOps.reportUsage(access, { session: "s1", turns }, Date.now());
        // The second comes while the first waits, as on the budget above: it reads the same mark.
        outcomes.push(
          ...(await Promise.allSettled([send(), send()])).map((r) =>
            r.status === "fulfilled"
              ? 200
              : r.reason instanceof HttpError
                ? r.reason.status
                : String(r.reason),
          ),
        );
        // Once the first is answered, the same report counts nothing more, and is answered.
        await send();
      },
    );
    expect(outcomes).toEqual([200, 503]);
    expect(
      await inAgent(ACCOUNTS.agent, (context) =>
        context.sql
          .exec<{ upTo: number }>("SELECT upTo FROM SessionTurnMark")
          .toArray(),
      ),
    ).toEqual([{ upTo: 20 }]);
  });

  it("refuses a session's turns for good a week after it ended, and not before (#541)", async () => {
    await world();
    const ended = (ago: number) =>
      inAgent(ACCOUNTS.agent, (context) =>
        context.sql
          .exec(
            "UPDATE Session SET state = 'ended', endedAt = ? WHERE id = 's1' RETURNING id",
            Date.now() - ago,
          )
          .toArray(),
      );
    await ended(6 * Ledger.DAY_MS);
    // Counted, and told that it has ended, so a window still at work in it learns so (githost#818).
    expect(await report([turn("writer000001.1", 1, 1)])).toMatchObject({
      status: 200,
      body: { ended: true },
    });
    await ended(8 * Ledger.DAY_MS);
    const late = await report([turn("writer000001.2", 1, 1)]);
    expect(late.status).toBe(410);
    expect(late.body).toMatchObject({ type: "too-late" });
  });

  it("counts a report's turns for the goal its session had then, and those with none as not said", async () => {
    await world();
    const goal = async (g: Session.Goal): Promise<number> =>
      await inAgent(
        ACCOUNTS.agent,
        (context) =>
          context.sql
            .exec(
              "UPDATE Session SET goal = ? WHERE id = 's1' RETURNING id",
              JSON.stringify(g),
            )
            .toArray().length,
      );
    await report([turn("t1", 1, 1)]); // 20, before it had a goal
    expect(await goal({ repo: "mona/notes", number: 7 })).toBe(1);
    await report([turn("t2", 2, 3), turn("t3", 3, 2)]); // 60 + 40
    await goal({ repo: "mona/notes", number: 8 });
    await report([turn("t4", 4, 1)]); // 20
    await report([turn("t4", 4, 1)]); // a retry counts once
    const top = await call(
      ACCOUNTS.agent,
      await seal("person"),
      "GET",
      "/usage/goals?limit=1",
      null,
    );
    expect(top.body).toEqual({
      goals: [
        {
          goal: "mona/notes#7",
          microUsd: 100,
          firstAt: anyNumber,
          lastAt: anyNumber,
        },
      ],
      others: 20,
      notSaid: 20,
      total: 140,
    });
  });

  /** When each message of a type waiting at the agent is due. */
  const waiting = async (type: string): Promise<number[]> =>
    await inAgent(ACCOUNTS.agent, (context) =>
      context.sql
        .exec<{ scheduled: number }>(
          "SELECT scheduled FROM actor_queue WHERE type = ? ORDER BY messageId",
          type,
        )
        .toArray()
        .map((r) => r.scheduled),
    );

  it("tells a goal's repository what was spent on it, and keeps a goal it refuses under its name", async () => {
    await world();
    const REPO = 4242;
    await env.directory
      .prepare(
        "INSERT INTO repos (id, owner_id, name, name_lc, created_at, state, at) VALUES (?, ?, 'notes', 'notes', 1, 'ready', 1)",
      )
      .bind(REPO, ACCOUNTS.person)
      .run();
    const goal = async (g: Session.Goal): Promise<void> => {
      await inAgent(ACCOUNTS.agent, (context) => {
        context.sql.exec(
          "UPDATE Session SET goal = ? WHERE id = 's1'",
          JSON.stringify(g),
        );
      });
    };
    const queued = async (): Promise<unknown[]> =>
      await inAgent(ACCOUNTS.agent, (context) =>
        context.sql
          .exec<{ payload: string }>(
            "SELECT payload FROM actor_queue WHERE type = 'usage/goal' ORDER BY messageId",
          )
          .toArray()
          .map((r): unknown => JSON.parse(r.payload)),
      );
    const tell = async (key: string): Promise<void> => {
      await inAgent(ACCOUNTS.agent, async (context) => {
        await UsageGoalOps.tellGoal(context, {
          type: "usage/goal",
          goal: key,
          agentId: ACCOUNTS.agent,
          chain: [ACCOUNTS.person],
        });
      });
    };
    // Words alone stay here; an issue's goal is queued once however many reports wait on it.
    await goal({ text: "tidy the docs" });
    await report([turn("t1", 1, 1)]);
    expect(await queued()).toEqual([]);
    await goal({ repo: "mona/notes", number: 7 });
    // The first is told at once.
    await report([turn("t2", 2, 1)]);
    expect((await waiting("usage/goal")).every((t) => t <= Date.now())).toBe(
      true,
    );
    await runs(ACCOUNTS.agent, "usage/goal");
    const before = Date.now();
    await report([turn("t2b", 2, 2)]);
    const next = await waiting("usage/goal");
    expect(next).toEqual([anyNumber]);
    expect(next[0]).toBeGreaterThanOrEqual(before + Ledger.SPEND_EVERY_MS);
    await report([turn("t3", 3, 2)]);
    // After that it runs five minutes after the first spend it covers, and the next leaves it as it is.
    expect(await waiting("usage/goal")).toEqual(next);
    expect(await queued()).toEqual([
      {
        type: "usage/goal",
        goal: "mona/notes#7",
        agentId: ACCOUNTS.agent,
        chain: [ACCOUNTS.person],
      },
    ]);
    // Sent: what it has spent there so far, to the repository's object, as auth acting for the agent.
    await tell("mona/notes#7");
    const sent = (await sentTo(env.RepoDomain, "r" + String(REPO))).filter(
      (s) => s.path === "/spend/goal",
    );
    // With its chain, so it reaches the repository as its own seal would.
    expect(sent.map((s) => s.body)).toEqual([
      {
        ownerId: ACCOUNTS.person,
        chain: [ACCOUNTS.person],
        budgetId: ACCOUNTS.agent,
        issue: { number: 7 },
        microUsd: 20,
        at: anyNumber,
      },
      {
        ownerId: ACCOUNTS.person,
        chain: [ACCOUNTS.person],
        budgetId: ACCOUNTS.agent,
        issue: { number: 7 },
        microUsd: 100,
        at: anyNumber,
      },
    ]);
    // Refused there (no such issue, or the agent can't read there): kept here under its goal.
    await runInDurableObject(
      env.RepoDomain.getByName("r" + String(REPO)),
      async (_i, state) => {
        await state.storage.put("refuseSpend", true);
      },
    );
    await tell("mona/notes#7");
    // A repository that isn't there: the same.
    await goal({ repo: "mona/gone", number: 9 });
    await report([turn("t4", 4, 1)]);
    await tell("mona/gone#9");
    const goals = await call(
      ACCOUNTS.agent,
      await seal("person"),
      "GET",
      "/usage/goals?limit=5",
      null,
    );
    // Each stays what the agent was set on, as it named it: the refused issue and the missing
    // repository too, told again at the next report (a refusal from a bug clears once it's fixed).
    expect(goals.body).toMatchObject({
      // Two spent the same, in either order.
      goals: expect.arrayContaining([
        expect.objectContaining({ goal: "mona/notes#7", microUsd: 100 }),
        expect.objectContaining({ goal: '"tidy the docs"', microUsd: 20 }),
        expect.objectContaining({
          goal: "mona/gone#9",
          microUsd: 20,
        }),
      ]) as unknown,
      notSaid: 0,
      total: 140,
    });
    // The next report on a refused goal asks its repository again.
    await goal({ repo: "mona/notes", number: 7 });
    await report([turn("t5", 5, 1)]);
    expect(await queued()).toContainEqual({
      type: "usage/goal",
      goal: "mona/notes#7",
      agentId: ACCOUNTS.agent,
      chain: [ACCOUNTS.person],
    });
  });

  it("tells a rule's repository what the sessions it started spent, the whole session long (githost#114)", async () => {
    await world();
    const REPO = 4343;
    const queued = async (): Promise<unknown[]> =>
      await inAgent(ACCOUNTS.agent, (context) =>
        context.sql
          .exec<{ payload: string }>(
            "SELECT payload FROM actor_queue WHERE type = 'usage/cause' ORDER BY messageId",
          )
          .toArray()
          .map((r): unknown => JSON.parse(r.payload)),
      );
    // Started by hand: no rule to tell.
    await report([turn("t1", 1, 1)]);
    expect(await queued()).toEqual([]);
    const cause: Session.Cause = {
      kind: "mod",
      repo: { repoId: REPO, name: "mona/notes" },
      run: 3,
      hook: "staleStatus",
      event: "schedule",
      subject: { type: "schedule", id: "staleStatus" },
      by: { accountId: ACCOUNTS.person, login: "mona" },
      brought: false,
    };
    await inAgent(ACCOUNTS.agent, (context) => {
      context.sql.exec(
        "UPDATE Session SET cause = ? WHERE id = 's1'",
        JSON.stringify(cause),
      );
    });
    // Queued once however many reports wait on it, and counted after a goal changes too.
    // The first is told at once.
    await report([turn("t2", 2, 1)]);
    expect((await waiting("usage/cause")).every((t) => t <= Date.now())).toBe(
      true,
    );
    await runs(ACCOUNTS.agent, "usage/cause");
    const before = Date.now();
    await report([turn("t2b", 2, 2)]);
    const next = await waiting("usage/cause");
    expect(next).toEqual([anyNumber]);
    expect(next[0]).toBeGreaterThanOrEqual(before + Ledger.SPEND_EVERY_MS);
    await inAgent(ACCOUNTS.agent, (context) => {
      context.sql.exec(
        "UPDATE Session SET goal = ? WHERE id = 's1'",
        JSON.stringify({ text: "something else" }),
      );
    });
    await report([turn("t3", 3, 2)]);
    expect(await waiting("usage/cause")).toEqual(next);
    expect(await queued()).toEqual([
      {
        type: "usage/cause",
        rule: String(REPO) + ":mod:staleStatus",
        agentId: ACCOUNTS.agent,
      },
    ]);
    await inAgent(ACCOUNTS.agent, async (context) => {
      await UsageCauseOps.tellCause(context, {
        type: "usage/cause",
        rule: String(REPO) + ":mod:staleStatus",
        agentId: ACCOUNTS.agent,
      });
    });
    const sent = (await sentTo(env.RepoDomain, "r" + String(REPO))).filter(
      (s) => s.path === "/spend/rule",
    );
    expect(sent.map((s) => s.body)).toEqual([
      {
        ownerId: ACCOUNTS.person,
        budgetId: ACCOUNTS.agent,
        kind: "mod",
        rule: "staleStatus",
        microUsd: 20,
        at: anyNumber,
      },
      {
        ownerId: ACCOUNTS.person,
        budgetId: ACCOUNTS.agent,
        kind: "mod",
        rule: "staleStatus",
        microUsd: 100,
        at: anyNumber,
      },
    ]);
  });

  it("keeps the session's activity at its latest turn by the turn's own time", async () => {
    await world();
    await report([{ ...turn("t2", 20, 1), state: "idle" }]);
    // An older turn sent late is counted, but doesn't say what the session is doing now.
    await report([{ ...turn("t1", 10, 1), state: "working" }]);
    const doing = await inAgent(
      ACCOUNTS.agent,
      (context) =>
        SessionSql.select(context.sql, { accountId: ACCOUNTS.agent, id: "s1" })
          ?.doing,
    );
    expect(doing).toMatchObject({ activity: "idle", activityAt: 20 });
    expect(await stateOf(ACCOUNTS.agent)).toMatchObject({ spent: 40 });
  });

  it("keeps what an idle session still has going of its own, until its next turn (githost#470)", async () => {
    await world();
    const doing = () =>
      inAgent(
        ACCOUNTS.agent,
        (context) =>
          SessionSql.select(context.sql, {
            accountId: ACCOUNTS.agent,
            id: "s1",
          })?.doing,
      );
    await report([{ ...turn("t1", 10, 1), state: "idle" }]);
    expect(await doing()).toMatchObject({ waits: null, wakeAt: null });
    // Within the minute, a change in what it waits on is written all the same.
    await report([
      {
        ...turn("t2", 20, 1),
        state: "idle",
        waits: "started",
        started: { count: 1, kind: "command", since: 15 },
        wakeAt: 5_000,
      },
    ]);
    expect(await doing()).toMatchObject({
      activity: "idle",
      waits: "started",
      started: { count: 1, kind: "command", since: 15 },
      wakeAt: 5_000,
    });
    // A kind githost has no word for, as a newer plugin may send, is left out, never kept or refused.
    expect(
      (
        await call(
          ACCOUNTS.agent,
          await seal("agent"),
          "POST",
          "/session/usage",
          {
            session: "s1",
            turns: [
              {
                ...turn("t2b", 25, 1),
                state: "idle",
                waits: "started",
                started: { count: 1, kind: "pnpm build" },
              },
            ],
          },
        )
      ).status,
    ).toBe(200);
    expect((await doing())?.started).toEqual({ count: 1 });
    // Working again, it waits on nothing.
    await report([{ ...turn("t3", 30, 1), state: "working" }]);
    expect(await doing()).toMatchObject({
      activity: "working",
      waits: null,
      started: null,
      wakeAt: null,
    });
    expect(
      (
        await call(
          ACCOUNTS.agent,
          await seal("agent"),
          "POST",
          "/session/usage",
          { session: "s1", turns: [{ ...turn("t4", 40, 1), waits: "soon" }] },
        )
      ).status,
    ).toBe(422);
    for (const started of [{ count: 0 }, { count: 1, since: "soon" }])
      expect(
        (
          await call(
            ACCOUNTS.agent,
            await seal("agent"),
            "POST",
            "/session/usage",
            { session: "s1", turns: [{ ...turn("t5", 50, 1), started }] },
          )
        ).status,
      ).toBe(422);
  });

  it("writes the same activity once a minute, and a late report still doesn't win", async () => {
    await world();
    const says = async (
      name: string,
      at: number,
      state: "working" | "idle",
    ): Promise<unknown> => {
      await report([{ ...turn(name, at, 1), state }]);
      return await inAgent(
        ACCOUNTS.agent,
        (context) =>
          SessionSql.select(context.sql, {
            accountId: ACCOUNTS.agent,
            id: "s1",
          })?.doing,
      );
    };
    const first = await says("t1", 1_000, "working");
    expect(first).toMatchObject({ activity: "working", activityAt: 1_000 });
    // The same again within the minute isn't written.
    expect(await says("t2", 41_000, "working")).toEqual(first);
    // From before the one that wasn't written: late, so it says nothing of now.
    expect(await says("t3", 31_000, "idle")).toEqual(first);
    // A minute after what's stored, it's written; since when it has been working stays.
    expect(await says("t4", 61_000, "working")).toEqual({
      ...(first as object),
      activityAt: 61_000,
    });
    // A change is written at once.
    expect(await says("t5", 62_000, "idle")).toMatchObject({
      activity: "idle",
      activityAt: 62_000,
    });
    // Every turn was counted.
    expect(await stateOf(ACCOUNTS.agent)).toMatchObject({ spent: 100 });
  });

  it("takes a report from the agent itself only, within its bounds", async () => {
    await world();
    const asOwner = await call(
      ACCOUNTS.agent,
      await seal("person"),
      "POST",
      "/session/usage",
      { session: "s1", turns: [turn("t1", 1, 1)] },
    );
    expect(asOwner.status).toBe(403);
    const models = Array.from({ length: 9 }, (_, i): Session.Turn => ({
      ...turn("t" + String(i), i, 1),
      usage: [
        {
          model: "m" + String(i),
          input: 0,
          output: 1,
          cacheCreation: 0,
          cacheRead: 0,
          cacheCreation1h: 0,
        },
      ],
    }));
    expect((await report(models)).status).toBe(422);
  });

  it("charges a turn's calls with a long prompt at their own price, and refuses a part larger than the whole (#737)", async () => {
    await world();
    const counts = (input: number): Session.TokenCounts => ({
      input,
      output: 0,
      cacheCreation: 0,
      cacheRead: 0,
      cacheCreation1h: 0,
    });
    const of = (id: string, all: number, long: number): Session.Turn => ({
      ...turn(id, 1, 1),
      usage: [
        { model: "claude-haiku-5-5", ...counts(all), long: counts(long) },
      ],
    });
    const before = (await stateOf(ACCOUNTS.agent)).spent;
    expect((await report([of("t1", 100_000, 100_001)])).status).toBe(422);
    expect((await stateOf(ACCOUNTS.agent)).spent).toBe(before);
    // 50,000 at $0.10 and 200,000 at $0.50.
    expect((await report([of("t1", 250_000, 200_000)])).status).toBe(200);
    expect((await stateOf(ACCOUNTS.agent)).spent).toBe(before + 105_000);
  });
});

describe("the engine's count, for an agent in githost's container", () => {
  /** The engine's claim for `agentId`'s container. */
  const container = (agentId: number = ACCOUNTS.agent): Promise<string> =>
    serviceSeal("engine", "container", { for: agentId });

  let reports = 0;
  /** One call to claude-opus-5-5 that wrote `output` tokens, as the engine read Claude's answer: its next report. */
  const used = (id: string, output: number, at = 5) => ({
    call: id,
    at,
    stream: "0b0e7c1a-1111-4222-8333-000000000000",
    seq: ++reports,
    usage: {
      model: "claude-opus-5-5",
      input: 0,
      output,
      cacheCreation: 0,
      cacheRead: 0,
      cacheCreation1h: 0,
    },
  });

  const door = async (body: unknown, as?: string) =>
    await call(
      ACCOUNTS.agent,
      as ?? (await container()),
      "POST",
      "/usage/claude",
      body,
    );

  /** The agent's session runs in githost's container. */
  const metered = async (): Promise<void> => {
    await inAgent(ACCOUNTS.agent, (context) => {
      context.sql
        .exec("UPDATE Session SET metered = 1 WHERE id = 's1' RETURNING id")
        .toArray();
    });
  };

  const spentNow = async (): Promise<number> =>
    (await stateOf(ACCOUNTS.agent)).spent;

  it("is the spend, each call once; the plugin's report then says only what the session is doing", async () => {
    await world();
    await funded(1e6);
    await metered();
    expect((await door(used("c1", 10))).status).toBe(200);
    expect(await spentNow()).toBe(200);
    // Told twice, counted once.
    expect((await door(used("c1", 10))).status).toBe(200);
    expect(await spentNow()).toBe(200);
    // Handed over again under a new number, after another call's: by its id, still once.
    const twice = used("c1b", 10);
    expect((await door(twice)).status).toBe(200);
    expect((await door(used("c1c", 10))).status).toBe(200);
    expect((await door({ ...twice, seq: ++reports })).status).toBe(200);
    expect(await spentNow()).toBe(600);
    // One Claude refused used nothing.
    expect((await door({ ...used("c0", 0, 6), usage: null })).status).toBe(200);

    // The plugin says the turn cost far more, and is idle now: only the second is taken.
    const plugin = await report([{ ...turn("t1", 50, 1000), state: "idle" }]);
    expect(plugin.status).toBe(200);
    expect(plugin.body).toMatchObject({ budget: { spent: 600 } });
    expect(await spentNow()).toBe(600);
    const doing = await inAgent(
      ACCOUNTS.agent,
      (context) =>
        SessionSql.select(context.sql, { accountId: ACCOUNTS.agent, id: "s1" })
          ?.doing,
    );
    expect(doing).toMatchObject({ activity: "idle", activityAt: 50 });

    await door(used("c2", 5, 60));
    expect(await spentNow()).toBe(700);
  });

  it("is priced as its call ran: twice in fast mode, and a cent for each web search (#621)", async () => {
    await world();
    await funded(1e6);
    await metered();
    const one = used("c1", 10);
    const ran = { ...one.usage, fast: true, us: false, searches: 2 };
    expect((await door({ ...one, usage: ran })).status).toBe(200);
    expect(await spentNow()).toBe(400 + 20_000);
    const wrong = { ...one, call: "c2", usage: { ...ran, searches: -1 } };
    expect((await door(wrong)).status).toBe(422);
    expect(await spentNow()).toBe(20_400);
  });

  it("a call says it's working until a turn is reported, and never over a turn's end", async () => {
    await world();
    await funded(1e6);
    await metered();
    const doing = async (): Promise<unknown> =>
      await inAgent(
        ACCOUNTS.agent,
        (context) =>
          SessionSql.select(context.sql, {
            accountId: ACCOUNTS.agent,
            id: "s1",
          })?.doing?.activity,
      );
    const says = async (id: string, at: number, state: "working" | "idle") => {
      await report([{ ...turn(id, at, 1), state }]);
    };
    await door(used("c1", 1, 1_000));
    expect(await doing()).toBe("working");
    // The call Claude Code makes once the turn is over, told after the turn's end, then before it.
    await says("t1", 2_000, "idle");
    await door(used("c2", 1, 3_000));
    expect(await doing()).toBe("idle");
    await says("t2", 4_000, "working");
    await door(used("c3", 1, 120_000));
    await says("t3", 119_000, "idle");
    expect(await doing()).toBe("idle");
    // Back up after a sleep, its first call says the turn it came up for is under way.
    await inAgent(ACCOUNTS.agent, (context) => {
      context.sql
        .exec(
          "UPDATE Session SET since = activitySince + 1 WHERE id = 's1' RETURNING id",
        )
        .toArray();
    });
    await door(used("c4", 1, 200_000));
    expect(await doing()).toBe("working");
  });

  it("counts a container's reports by their numbers: one told again, however much later, counts once", async () => {
    const stream = "0b0e7c1a-1111-4222-8333-444455556666";
    const marks = async (): Promise<unknown> =>
      await inAgent(
        ACCOUNTS.agent,
        (context) =>
          LedgerSql.selectCounting(context.sql, ACCOUNTS.agent).marks,
      );
    const nth = (seq: number) => ({
      ...used("n" + String(seq), 1),
      stream,
      seq,
    });
    await world();
    await funded(1e6);
    await metered();
    // More than the ids remembered (64), so only the number says the first is counted.
    for (let seq = 1; seq <= 70; seq++)
      expect((await door(nth(seq))).status).toBe(200);
    expect(await spentNow()).toBe(70 * 20);
    expect((await door(nth(1))).status).toBe(200);
    expect((await door(nth(70))).status).toBe(200);
    expect(await spentNow()).toBe(70 * 20);
    // One the engine gave up on leaves a gap, which is nothing to count.
    expect((await door(nth(72))).status).toBe(200);
    expect(await spentNow()).toBe(71 * 20);
    expect(await marks()).toEqual({ [stream]: 72 });
    // Its container gone, with every report answered, nothing of it is kept.
    expect((await door({ over: stream })).status).toBe(200);
    expect(await marks()).toEqual({});
    expect((await door({ ...nth(1), stream: "x" })).status).toBe(422);
    const { stream: _, seq: __, ...unnumbered } = nth(1);
    expect((await door(unnumbered)).status).toBe(422);
    expect((await door({ ...nth(1), seq: 0 })).status).toBe(422);
  });

  it("counts a numbered report in the rows it writes anyway: the number costs none of its own", async () => {
    await world();
    await funded(1e6);
    await metered();
    type Cursor = ReturnType<Account.Context["sql"]["exec"]>;
    const cursors: Cursor[] = [];
    await inAgent(ACCOUNTS.agent, ({ sql }) => {
      const exec = sql.exec.bind(sql);
      Object.defineProperty(sql, "exec", {
        configurable: true,
        value: (query: string, ...bindings: unknown[]): Cursor => {
          const cursor = exec(query, ...bindings);
          cursors.push(cursor);
          return cursor;
        },
      });
    });
    const rows = async (body: unknown): Promise<readonly number[]> => {
      cursors.length = 0;
      expect((await door(body)).status).toBe(200);
      return [
        cursors.reduce((n, c) => n + c.rowsRead, 0),
        cursors.reduce((n, c) => n + c.rowsWritten, 0),
      ];
    };
    const stream = "0b0e7c1a-1111-4222-8333-444455556666";
    // The first call of a day makes its entry; those after it add to it.
    await rows(used("r0", 1));
    const first = await rows({ ...used("r2", 1), stream, seq: 1 });
    const later = await rows({ ...used("r3", 1), stream, seq: 2 });
    expect(later).toEqual(first);
    expect(first[1]).toBeLessThanOrEqual(2);
    // Told again, its number says so: nothing is written.
    expect((await rows({ ...used("r3", 1), stream, seq: 2 }))[1]).toBe(0);
    // Counted before by its id alone, it still moves the mark.
    expect((await door({ ...used("r3", 1), stream, seq: 3 })).status).toBe(200);
    expect(
      await inAgent(
        ACCOUNTS.agent,
        (context) =>
          LedgerSql.selectCounting(context.sql, ACCOUNTS.agent).marks,
      ),
    ).toMatchObject({ [stream]: 3 });
  });

  it("counts a numbered report charged to a budget above in the rows it writes anyway", async () => {
    const MID = 1_099_511_700_004;
    await world();
    await funded(1e6);
    await child(MID, ACCOUNTS.agent);
    await inAgent(MID, (context) => {
      SessionSql.insert(
        context.sql,
        {
          accountId: MID,
          id: "s1",
          runner: "r1",
          runnerOwnerId: ACCOUNTS.person,
          startedBy: ACCOUNTS.person,
          goal: null,
          message: null,
          renews: null,
          resumes: null,
          metered: true,
          place: "computer",
        },
        Date.now(),
      );
    });
    type Cursor = ReturnType<Account.Context["sql"]["exec"]>;
    /** What one call's report writes at the agent: `queued`, with its home's telling due already. */
    const written = async (name: string, queued: boolean): Promise<number> => {
      const cursors: Cursor[] = [];
      await inAgent(MID, ({ sql }) => {
        LedgerSql.setToldDue(sql, MID, queued ? 1 : null);
        sql.exec("DELETE FROM actor_queue");
        const exec = sql.exec.bind(sql);
        Object.defineProperty(sql, "exec", {
          configurable: true,
          value: (query: string, ...bindings: unknown[]): Cursor => {
            const cursor = exec(query, ...bindings);
            cursors.push(cursor);
            return cursor;
          },
        });
      });
      const answer = await call(
        MID,
        await container(MID),
        "POST",
        "/usage/claude",
        { ...used(name, 1), budgetId: ACCOUNTS.agent },
      );
      expect(answer.status).toBe(200);
      await inAgent(MID, ({ sql }) => {
        Reflect.deleteProperty(sql, "exec");
      });
      return cursors.reduce((n, c) => n + c.rowsWritten, 0);
    };
    // The telling, when it isn't queued yet, adds 3: when it's due, and its message.
    await written("b0", true);
    expect([await written("b1", true), await written("b2", false)]).toEqual([
      1, 4,
    ]);
  });

  it("keeps what a call cost until the budget that let it go can be told", async () => {
    const MID = 1_099_511_700_003;
    await world();
    await funded(1e6);
    await child(MID, ACCOUNTS.agent);
    await inAgent(MID, (context) => {
      SessionSql.insert(
        context.sql,
        {
          accountId: MID,
          id: "s1",
          runner: "r1",
          runnerOwnerId: ACCOUNTS.person,
          startedBy: ACCOUNTS.person,
          goal: null,
          message: null,
          renews: null,
          resumes: null,
          metered: true,
          place: "computer",
        },
        Date.now(),
      );
    });
    const back = await unreached(ACCOUNTS.agent);
    const cost = await call(
      MID,
      await container(MID),
      "POST",
      "/usage/claude",
      { ...used("c1", 10), budgetId: ACCOUNTS.agent },
    );
    expect(cost.status).toBe(200);
    expect(await spentNow()).toBe(0);
    await back();
    await runs(MID, "budget/told");
    expect(await spentNow()).toBe(200);
    expect(await ledgerOf(ACCOUNTS.agent)).toMatchObject([
      { kind: "spend", amount: 200, other: MID, output: 10 },
      { kind: "set" },
    ]);
  });

  it("spends the budget out, and says so, as a report would", async () => {
    await world();
    await funded(100);
    await metered();
    expect((await door(used("c1", 10))).status).toBe(200);
    expect((await stateOf(ACCOUNTS.agent)).exhaustedAt).toEqual(anyNumber);
    await tells(ACCOUNTS.agent);
    expect(await deliveries(ACCOUNTS.person)).toHaveLength(1);
    // A spent budget stops the model, not githost: the agent's credential still seals, unstopped,
    // so it can still message its person and its chain to be funded (githost#77).
    const verified = await stubOf("agent").fetch("https://auth/verify", {
      method: "POST",
      headers: {
        Authorization:
          "Bearer " + (await rawToken("agent", "personal", "agent")),
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ aud: ["repo"], rid: "spent", meter: null }),
    });
    const answer: unknown = await verified.json<unknown>();
    expect(verified.status).toBe(200);
    const sealed: unknown =
      typeof answer === "object" && answer !== null
        ? Reflect.get(answer, "seal")
        : undefined;
    if (typeof sealed !== "string") throw new Error("no seal");
    const keys = await importIssuerKeys(
      env.PRINCIPAL_PUBLIC_KEYS,
      env.SERVICE_PUBLIC_KEYS,
    );
    const opened = await getAuthClaims(
      new Request("https://x/", {
        headers: { Authorization: "Bearer " + sealed },
      }),
      { keys, self: "repo" },
    );
    expect(opened?.claims).toMatchObject({ kind: "agent", id: ACCOUNTS.agent });
    expect(
      opened === undefined ? 1 : Reflect.get(opened.claims, "stopped"),
    ).toBeUndefined();
  });

  it("is taken on the engine's claim for this agent's own container alone", async () => {
    await world();
    await metered();
    expect((await door(used("c1", 1), await seal("agent"))).status).toBe(403);
    expect(
      (await door(used("c1", 1), await container(ACCOUNTS.agent + 1))).status,
    ).toBe(404);
    expect((await door({ ...used("c1", 1), call: "" })).status).toBe(422);
    expect(await spentNow()).toBe(0);
  });

  it("keeps what a call cost until its budget is set up", async () => {
    await world();
    await funded(1e6);
    const { since } = await inAgent(ACCOUNTS.agent, (context) =>
      context.sql
        .exec<{ since: number }>("DELETE FROM SpendsFrom RETURNING since")
        .one(),
    );
    // Nor is it known yet that this is the session whose calls the engine counts.
    expect((await door(used("c1", 10))).status).toBe(200);
    expect(await spentNow()).toBe(0);
    await runs(ACCOUNTS.agent, "budget/spend").catch(() => undefined);
    await inAgent(ACCOUNTS.agent, (context) => {
      context.sql.exec(
        "INSERT INTO SpendsFrom (accountId, since, budgetId) VALUES (?, ?, ?)",
        ACCOUNTS.agent,
        since,
        ACCOUNTS.agent,
      );
    });
    await runs(ACCOUNTS.agent, "budget/spend");
    expect(await spentNow()).toBe(200);
  });

  it("counts a call once that waited for its budget, where its second copy was counted meanwhile", async () => {
    await world();
    await funded(1e6);
    await metered();
    const { since } = await inAgent(ACCOUNTS.agent, (context) =>
      context.sql
        .exec<{ since: number }>("DELETE FROM SpendsFrom RETURNING since")
        .one(),
    );
    const one = used("c1", 10);
    expect((await door(one)).status).toBe(200);
    expect(await spentNow()).toBe(0);
    await inAgent(ACCOUNTS.agent, (context) => {
      context.sql.exec(
        "INSERT INTO SpendsFrom (accountId, since, budgetId) VALUES (?, ?, ?)",
        ACCOUNTS.agent,
        since,
        ACCOUNTS.agent,
      );
    });
    // Handed over again under a new number, and counted at once; then the queue runs the first.
    expect((await door({ ...one, seq: ++reports })).status).toBe(200);
    expect(await spentNow()).toBe(200);
    await runs(ACCOUNTS.agent, "budget/spend");
    expect(await spentNow()).toBe(200);
  });

  it("has no session to count on for an agent not in githost's container", async () => {
    await world();
    const r = await door(used("c1", 1));
    expect(r.status).toBe(404);
    expect(r.body).toMatchObject({ type: "no-session" });
    // And the plugin's report is its spend, as ever.
    await funded(1e6);
    await report([turn("t1", 1, 10)]);
    expect(await spentNow()).toBe(200);
  });
});

/** Who's told that `id`'s money is running low or spent, told. */
const tells = (id: number): Promise<void> => runs(id, "budget/low");

describe("a budget running low", () => {
  const LOW = 1_099_511_700_001;
  const LOWER = 1_099_511_700_002;

  /** `id`'s session spends `dollars`. */
  const spends = async (id: number, dollars: number): Promise<void> => {
    await spendMicros(id, dollars * 1e6);
  };
  /** What it was told of its money running low: what each fund says is the funding tests'. */
  const titles = async (id: number): Promise<unknown[]> =>
    (await deliveries(id))
      .filter((d) => field(d, "settled") !== true)
      .map((d) => field(d, "subject", "title"))
      .filter((t) => !String(t).startsWith("Budget: funded"));

  /** What settled the person's line that asked for money for the agent (githost#730). */
  const settled = async (): Promise<unknown[]> => {
    await runs(ACCOUNTS.agent, "budget/tell");
    return (await deliveries(ACCOUNTS.person))
      .filter((d) => field(d, "settled") === true)
      .map((d) => [field(d, "subject", "id"), field(d, "subject", "title")]);
  };
  const LINE = "budget:" + String(ACCOUNTS.agent);

  it("asks its person on one line, which is settled once it has money again (githost#730)", async () => {
    await world();
    await funded(10e6);
    await spends(ACCOUNTS.agent, 7);
    await tells(ACCOUNTS.agent);
    // Still low: the line stands.
    await funded(10_000);
    expect(await settled()).toEqual([]);
    await spends(ACCOUNTS.agent, 3.01);
    await tells(ACCOUNTS.agent);
    const asked = (await deliveries(ACCOUNTS.person)).map((d) =>
      field(d, "subject", "id"),
    );
    expect(asked).toEqual([LINE, LINE]);
    await funded(20e6);
    await funded(20e6);
    // Once, however often it's funded after.
    expect(await settled()).toEqual([
      [LINE, "mona/scout has $20.00 to spend again"],
    ]);
  });

  it("never settles a newer ask by an older one's late settling (githost#730)", async () => {
    await world();
    await funded(10e6);
    await spends(ACCOUNTS.agent, 10);
    await tells(ACCOUNTS.agent);
    await funded(20e6);
    const first = await settled();
    expect(first).toHaveLength(1);
    await spends(ACCOUNTS.agent, 20);
    await tells(ACCOUNTS.agent);
    // The first settling, had it failed then, tried again only now.
    await inAgent(ACCOUNTS.agent, (context) => {
      QueueSql.enqueue<Budget.TellMessage>(
        context.sql,
        {
          type: "budget/tell",
          to: ACCOUNTS.person,
          news: "settled",
          by: null,
          title: "mona/scout has $20.00 to spend again",
          at: Date.now(),
          tries: 1,
        },
        { priority: Queue.PRIORITY_BACKGROUND },
      );
    });
    expect(await settled()).toEqual(first);
    // The newer ask still stands, and money settles it.
    await funded(30e6);
    expect(await settled()).toHaveLength(2);
  });

  it("asks its person no longer once somebody stops or retires it (githost#730)", async () => {
    for (const [method, path, title] of [
      ["PUT", "/stop", "mona/scout was stopped, so it needs no budget for now"],
      ["POST", "/retire", "mona/scout was retired, so it needs no more budget"],
    ] as const) {
      await world();
      await funded(10e6);
      await spends(ACCOUNTS.agent, 10);
      await tells(ACCOUNTS.agent);
      const before = (await settled()).length;
      const done = await call(
        ACCOUNTS.agent,
        await seal("person"),
        method,
        path,
        method === "POST" ? { reason: null } : null,
      );
      expect(done.status).toBeLessThan(300);
      expect((await settled()).slice(before)).toEqual([[LINE, title]]);
    }
  });

  it("asks its person no longer once its goal is called done, unless others spend from its budget (githost#895)", async () => {
    const called = async (verdict: "done" | "not_yet"): Promise<void> => {
      const person = await seal("person");
      const goal = { sentence: "Ship it.", body: "All of it.", issue: null };
      const set = await call(ACCOUNTS.agent, person, "PUT", "/goal", { goal });
      expect(set.status, JSON.stringify(set.body)).toBeLessThan(300);
      const said = await call(ACCOUNTS.agent, person, "POST", "/goal/calls", {
        verdict,
        reason: "Because.",
      });
      expect(said.status, JSON.stringify(said.body)).toBe(201);
    };
    await world();
    await funded(10e6);
    await spends(ACCOUNTS.agent, 7);
    await tells(ACCOUNTS.agent);
    await called("not_yet");
    expect(await settled()).toEqual([]);
    await called("done");
    expect(await settled()).toEqual([
      [
        LINE,
        "mona/scout has finished its goal, so it needs no more budget for now",
      ],
    ]);
    await world();
    await funded(20e6);
    await child(LOW, ACCOUNTS.agent);
    await spends(LOW, 14);
    await tells(ACCOUNTS.agent);
    const before = (await settled()).length;
    await called("done");
    expect((await settled()).slice(before)).toEqual([]);
  });

  it("tells its person and itself once, and again only after it's given more", async () => {
    await world();
    await funded(10e6);
    await spends(ACCOUNTS.agent, 4);
    await tells(ACCOUNTS.agent);
    expect(await titles(ACCOUNTS.person)).toEqual([]);
    await spends(ACCOUNTS.agent, 2);
    await spends(ACCOUNTS.agent, 1);
    await tells(ACCOUNTS.agent);
    expect(await titles(ACCOUNTS.person)).toEqual([
      "mona/scout has $3.00 left, and spent $7.00 in the last day, so it may stop before tomorrow. Add to its budget to keep it going",
    ]);
    // $7 in five minutes is $84 an hour: $3 is about two minutes of that, said as five.
    expect(await titles(ACCOUNTS.agent)).toEqual([
      "Budget: you have $3.00 left, about 5 minutes at your pace. You stop when that's spent, until it's raised. The person you work for has been told. If you need more to finish, tell them how much, and what's waiting on it",
    ]);
    const seen = await call(
      ACCOUNTS.agent,
      await seal("person"),
      "GET",
      "/budget",
      null,
    );
    expect(field(seen.body, "pace")).toEqual({ perHour: 84e6, lastDay: 7e6 });
    expect(field(seen.body, "lowAt")).toEqual(expect.any(Number));
    await funded(20e6);
    await spends(ACCOUNTS.agent, 1);
    await tells(ACCOUNTS.agent);
    expect(await titles(ACCOUNTS.person)).toHaveLength(1);
    await spends(ACCOUNTS.agent, 8);
    await tells(ACCOUNTS.agent);
    expect(await titles(ACCOUNTS.person)).toHaveLength(2);
  });

  it("isn't said again for a sum that leaves it low", async () => {
    await world();
    await funded(10e6);
    await spends(ACCOUNTS.agent, 7);
    await tells(ACCOUNTS.agent);
    expect(await titles(ACCOUNTS.person)).toHaveLength(1);
    for (let i = 0; i < 3; i++) {
      await funded(10_000);
      await spends(ACCOUNTS.agent, 0.01);
      await tells(ACCOUNTS.agent);
    }
    expect(await titles(ACCOUNTS.person)).toHaveLength(1);
  });

  it("asks for nothing for an agent somebody stopped, until it's started again", async () => {
    await world();
    await funded(10e6);
    const stop = async (method: "PUT" | "DELETE"): Promise<number> =>
      (await call(ACCOUNTS.agent, await seal("person"), method, "/stop", null))
        .status;
    // Found low just before the stop, and not yet told; then its last turn comes in.
    await spends(ACCOUNTS.agent, 7);
    expect(await stop("PUT")).toBeLessThan(300);
    await spends(ACCOUNTS.agent, 0.5);
    await tells(ACCOUNTS.agent);
    const said = async (): Promise<unknown[]> =>
      (await titles(ACCOUNTS.person)).filter((t) =>
        String(t).includes("Add to its budget"),
      );
    expect(await said()).toEqual([]);
    expect(await stop("DELETE")).toBeLessThan(300);
    await spends(ACCOUNTS.agent, 0.5);
    await tells(ACCOUNTS.agent);
    expect(await said()).toHaveLength(1);
  });

  it("tells the agent that made it, and no person, when that agent can cover it", async () => {
    await world();
    await funded(1000e6);
    await child(LOW, ACCOUNTS.agent);
    await given(LOW, 10);
    await spends(LOW, 8);
    await tells(LOW);
    expect(await titles(ACCOUNTS.person)).toEqual([]);
    expect(await titles(ACCOUNTS.agent)).toEqual([
      "mona/child" +
        String(LOW) +
        " has $2.00 left, about 5 minutes at its pace. It stops when that's spent. Add to its budget to keep it going",
    ]);
    expect(String((await titles(LOW))[0])).toContain(
      "mona/scout has been told",
    );
  });

  it("goes past an agent that can't cover it to one that can give that one more", async () => {
    await world();
    await funded(1000e6);
    await child(LOW, ACCOUNTS.agent);
    await child(LOWER, LOW, [ACCOUNTS.agent]);
    await given(LOW, 20);
    await given(LOWER, 10);
    await spends(LOWER, 8);
    await tells(LOWER);
    const maker = "mona/child" + String(LOW);
    expect(await titles(ACCOUNTS.agent)).toEqual([
      "mona/child" +
        String(LOWER) +
        " has $2.00 left, about 5 minutes at its pace. It stops when that's spent. " +
        maker +
        " can't cover it: add to " +
        maker +
        "'s budget so it can",
    ]);
    expect(await titles(LOW)).toEqual([]);
    expect(await titles(ACCOUNTS.person)).toEqual([]);
  });

  it("tells the person, and no agent, when the one that made it is stopped: nothing given to that one gets further", async () => {
    await world();
    await funded(1000e6);
    await child(LOW, ACCOUNTS.agent);
    await child(LOWER, LOW, [ACCOUNTS.agent]);
    await given(LOW, 200);
    await given(LOWER, 10);
    const stop = await call(LOW, await seal("person"), "PUT", "/stop", null);
    expect(stop.status).toBeLessThan(300);
    await spends(LOWER, 8);
    await tells(LOWER);
    expect(await titles(ACCOUNTS.agent)).toEqual([]);
    // A day ahead, as a person always is.
    expect(await titles(ACCOUNTS.person)).toEqual([
      "mona/child" +
        String(LOWER) +
        " has $2.00 left, and spent $8.00 in the last day, so it may stop before tomorrow. No agent above it can cover it. Add to its budget to keep it going",
    ]);
  });

  it("spent, is told up its chain the same way: past a maker that's spent itself", async () => {
    await world();
    await funded(1000e6);
    await child(LOW, ACCOUNTS.agent);
    await child(LOWER, LOW, [ACCOUNTS.agent]);
    await given(LOW, 20);
    await given(LOWER, 10);
    await spends(LOW, 20);
    await tells(LOW);
    await spends(LOWER, 10);
    await tells(LOWER);
    const maker = "mona/child" + String(LOW);
    expect(await titles(ACCOUNTS.agent)).toEqual([
      maker + " used up its budget of $20.00: fund it to let it go on",
      "mona/child" +
        String(LOWER) +
        " used up its budget of $10.00. " +
        maker +
        " can't cover it: add to " +
        maker +
        "'s budget so it can",
    ]);
    expect(await titles(LOW)).toEqual([]);
    expect(await titles(ACCOUNTS.person)).toEqual([]);
  });

  it("says the agents that spend from it stop too", async () => {
    await world();
    await funded(20e6);
    await child(LOW, ACCOUNTS.agent);
    await spends(LOW, 14);
    await tells(ACCOUNTS.agent);
    const [low] = await titles(ACCOUNTS.person);
    expect(low).toContain(
      "so it may stop before tomorrow, and so may the agents that spend from its budget. Add to its budget",
    );
    expect(String((await titles(ACCOUNTS.agent))[0])).toContain(
      "You stop when that's spent, until it's raised, and so do the agents that spend from your budget. ",
    );
  });

  it("tells the person when no agent above can cover it", async () => {
    await world();
    await funded(25e6);
    await child(LOW, ACCOUNTS.agent);
    await given(LOW, 10);
    await spends(LOW, 8);
    await tells(LOW);
    expect(await titles(ACCOUNTS.agent)).toEqual([]);
    expect(await titles(ACCOUNTS.person)).toEqual([
      "mona/child" +
        String(LOW) +
        " has $2.00 left, about 5 minutes at its pace. It stops when that's spent. No agent above it can cover it. Add to its budget to keep it going",
    ]);
  });
});

describe("an Account's alarm", () => {
  it("has enough calls for its costliest message, which would otherwise never run", () => {
    expect(maxCost(AccountActor.policies, FOUND_RETRIES)).toBe(
      ALARM_BUDGETS.AccountDomain - TELL_STUCK_COST,
    );
    expect(ALARM_BUDGETS.AccountDomain).toBe(
      Transcript.WHOLE_COST + FOUND_RETRIES + TELL_STUCK_COST,
    );
  });

  it("may make no more calls than the Worker's own number, which its limit in production is set from", () => {
    expect(ALARM_BUDGETS.AccountDomain).toBeLessThanOrEqual(maxSubrequests());
  });
});

describe("a team spending one budget", () => {
  const MID = 1_099_511_700_003;
  const LEAF = 1_099_511_700_004;

  /** `id` spends `dollars`, from the budget above when it has none of its own; how that one stands. */
  const spends = async (
    id: number,
    dollars: number,
  ): Promise<Budget.Standing> => await spendMicros(id, dollars * 1e6);

  it("spends from the nearest budget above, made before it was set or not, and counts each dollar once", async () => {
    await world();
    await child(MID, ACCOUNTS.agent);
    await child(LEAF, MID, [ACCOUNTS.agent]);
    // Spent while nothing above had a limit: counted, against none.
    expect((await spends(LEAF, 2)).state).toMatchObject({
      budget: null,
      spent: 2e6,
    });
    await funded(10e6);
    // Two below the budget, with none between: the agent's budget takes it, all $10 of it still there.
    const held = await spends(LEAF, 3);
    expect(held).toMatchObject({
      budgetId: ACCOUNTS.agent,
      state: { budget: 12e6, spent: 5e6, exhaustedAt: null },
      used: { microUsd: 5e6 },
      spentAt: null,
    });
    // Its maker's too, into the same budget, which says who spent it.
    await spends(MID, 1);
    const ledger = await ledgerOf(ACCOUNTS.agent);
    expect(ledger.slice(0, 2).map((e) => [e.kind, e.amount, e.other])).toEqual(
      expect.arrayContaining([
        ["spend", 1e6, MID],
        ["spend", 5e6, LEAF],
      ]),
    );
    // Its own $2 beside them: a page says how much of the $8 was theirs.
    await spends(ACCOUNTS.agent, 2);
    expect(await budgetOf(ACCOUNTS.agent)).toMatchObject({
      state: { spent: 8e6 },
      spentBelow: 6e6,
    });
    // One that spends from another's has none under it to tell of.
    expect(await budgetOf(LEAF)).toMatchObject({ spentBelow: 0 });
    // Nothing of it is kept at the agents that spent it.
    expect(await ledgerOf(MID)).toEqual([]);
    expect(await ledgerOf(LEAF)).toEqual([]);
    // Past the budget, the answer is spent, so the plugin stops the session.
    expect((await spends(LEAF, 7)).spentAt).toEqual(expect.any(Number));
  });

  it("takes it at the nearest one that has a budget, once that one has its own", async () => {
    await world();
    await funded(100e6);
    await child(MID, ACCOUNTS.agent);
    await child(LEAF, MID, [ACCOUNTS.agent]);
    await spends(LEAF, 2);
    await given(MID, 10);
    // The budget it spent from hears so, and sends it there.
    await runs(MID, "budget/land");
    expect(await spends(LEAF, 1)).toMatchObject({
      budgetId: MID,
      state: { budget: 10e6, spent: 1e6 },
    });
    expect(await stateOf(ACCOUNTS.agent)).toMatchObject({
      spent: 2e6,
      allotted: 0,
    });
  });

  it("learns of its own share from the budget above, whichever it hears from first", async () => {
    await world();
    await funded(100e6);
    await child(MID, ACCOUNTS.agent);
    await spends(MID, 2);
    // Written out above, and not landed yet: the giver stopped between the two.
    await inAgent(ACCOUNTS.agent, (context) => {
      context.storage.transactionSync(() =>
        LedgerSql.append(
          context,
          Ledger.moneyEntry({
            id: "fund:share",
            kind: "open",
            at: Date.now(),
            microUsd: -5e6,
            agentId: MID,
            otherId: MID,
            byId: ACCOUNTS.agent,
          }),
        ),
      );
    });
    expect(await spends(MID, 1)).toMatchObject({
      budgetId: MID,
      state: { budget: 5e6, spent: 1e6 },
    });
    expect(await stateOf(ACCOUNTS.agent)).toMatchObject({
      spent: 2e6,
      allotted: 5e6,
    });
    // Landing after that changes nothing.
    const land = await call(
      MID,
      await serviceSeal("auth", "budget", { for: ACCOUNTS.agent }),
      "POST",
      "/budget/land",
      {
        entry: Ledger.moneyEntry({
          id: "fund:share",
          kind: "open",
          at: Date.now(),
          microUsd: 5e6,
          agentId: MID,
          otherId: ACCOUNTS.agent,
          byId: ACCOUNTS.agent,
        }),
      },
    );
    expect(land.body).toMatchObject({ replayed: true });
    expect(await stateOf(MID)).toMatchObject({ budget: 5e6, spent: 1e6 });
  });

  it("writes a call's cost to the budget that let it go, though it has its own since", async () => {
    await world();
    await funded(100e6);
    await child(MID, ACCOUNTS.agent);
    await spends(MID, 1);
    await given(MID, 10);
    await inAgent(MID, async (context) => {
      await BudgetSpendOps.spend(
        context,
        "test",
        [
          {
            ...Ledger.moneyEntry({
              id: "call:late",
              kind: "open",
              at: Date.now(),
              microUsd: -2e6,
              agentId: MID,
            }),
            kind: "spend",
            model: "claude-opus-5-5",
          },
        ],
        ACCOUNTS.agent,
      );
    });
    expect(await stateOf(ACCOUNTS.agent)).toMatchObject({ spent: 3e6 });
    expect(await stateOf(MID)).toMatchObject({ spent: 0 });
  });

  it("goes on from the budget above when the one it spent from retires, which takes back what was left", async () => {
    await world();
    await funded(20e6);
    await child(MID, ACCOUNTS.agent);
    await child(LEAF, MID, [ACCOUNTS.agent]);
    const share = await call(
      ACCOUNTS.agent,
      await seal("agent"),
      "PUT",
      "/budget/children/" + String(MID),
      { amount: 10e6 },
    );
    expect(share.status).toBe(200);
    expect(await spends(LEAF, 1)).toMatchObject({
      budgetId: MID,
      state: { budget: 10e6 },
    });
    await retires(MID);
    expect(await stateOf(ACCOUNTS.agent)).toMatchObject({
      budget: 20e6,
      spent: 1e6,
      allotted: 0,
    });
    expect(await spends(LEAF, 2)).toMatchObject({
      budgetId: ACCOUNTS.agent,
      state: { budget: 20e6, spent: 3e6 },
    });
  });

  it("stops, and never goes on unbounded, moved up to a person from under a limit", async () => {
    await world();
    await funded(10e6);
    await child(MID, ACCOUNTS.agent);
    await spends(MID, 1);
    const limited = await inAgent(MID, (context) =>
      BudgetMoneyOps.limitedNow(context, "test"),
    );
    expect(limited).toBe(true);
    await inAgent(MID, (context) => {
      context.storage.transactionSync(() => {
        BudgetMoneyOps.moveTo(
          context,
          { creatorId: ACCOUNTS.person, retired: false, limited },
          Date.now(),
        );
      });
    });
    const after = await spends(MID, 1);
    expect(after.budgetId).toBe(MID);
    expect(after.spentAt).toEqual(expect.any(Number));
    // Given a budget of its own, it goes on from that.
    const fund = await call(MID, await seal("person"), "POST", "/budget/fund", {
      amount: 5e6,
    });
    expect(fund.body).toMatchObject({ resumed: true });
    expect((await spends(MID, 1)).spentAt).toBeNull();
    expect(String((await titles(MID)).at(-1))).toMatch(/^Budget: funded/);
  });

  /** The agents that spend from `id`'s budget hear of a raise. */
  const raises = (id: number): Promise<void> => runs(id, "budget/raised");
  const titles = async (id: number): Promise<unknown[]> =>
    (await deliveries(id)).map((d) => field(d, "subject", "title"));

  it("a raise wakes the agents below that the spent budget stopped", async () => {
    await world();
    await funded(10e6);
    await child(MID, ACCOUNTS.agent);
    await child(LEAF, MID, [ACCOUNTS.agent]);
    expect((await spends(LEAF, 11)).spentAt).toEqual(expect.any(Number));
    await funded(5e6);
    await raises(ACCOUNTS.agent);
    expect(await titles(LEAF)).toEqual([
      "Budget: the budget you spend from was raised, $4.00 to spend between you and the rest of your team",
    ]);
    // Its maker never spent from it, so it hears nothing.
    expect(await titles(MID)).toEqual([]);
  });

  it("a raise it couldn't be told of answers so, and the budget's queue asks again (githost#858)", async () => {
    await world();
    await funded(10e6);
    await child(MID, ACCOUNTS.agent);
    await child(LEAF, MID, [ACCOUNTS.agent]);
    await spends(LEAF, 11);
    const caller = await callerOf(
      await serviceSeal("auth", "budget", { for: ACCOUNTS.agent }),
    );
    const raised = await inAgent(LEAF, async (context) => {
      const silent = new Proxy(context.env.InboxDomain, {
        get: (of, name) =>
          name === "getByName"
            ? () => ({
                fetch: () =>
                  Promise.resolve(new Response("{}", { status: 500 })),
              })
            : (Reflect.get(of, name) as unknown),
      });
      return await BudgetSpendOps.raised(
        {
          context: { ...context, env: { ...context.env, InboxDomain: silent } },
          rid: "test",
          admitted: { onlyAsAdmin: false, reason: undefined },
          caller,
        },
        { budgetId: ACCOUNTS.agent, left: 4e6, at: Date.now() },
      ).then(
        () => 204,
        (error: unknown) => (error instanceof HttpError ? error.status : error),
      );
    });
    expect(raised).toBe(503);
  });

  it("a page of a raise told again is the same news to an agent that heard it (githost#858)", async () => {
    await world();
    await funded(10e6);
    await child(MID, ACCOUNTS.agent);
    await child(LEAF, MID, [ACCOUNTS.agent]);
    await spends(LEAF, 11);
    await funded(5e6);
    await raises(ACCOUNTS.agent);
    const first = (await deliveries(LEAF)).at(-1);
    const at = Number(field(first, "at"));
    // As when another agent on the page didn't answer, and the page is told again.
    await inAgent(ACCOUNTS.agent, async (context) => {
      await BudgetSpendOps.tellRaised(context, {
        type: "budget/raised",
        after: 0,
        tries: 1,
        at,
      });
    });
    // Its Inbox drops what it has already.
    expect(await deliveries(LEAF)).toEqual([first]);
  });

  /** `id`'s context, whose calls to a binding's object are answered by `answer` where it answers. */
  const withAnswers = <T>(
    id: number,
    binding: "AccountDomain" | "InboxDomain",
    answer: (name: string) => Response | undefined,
    run: (context: Account.Context) => Promise<T>,
  ): Promise<T> =>
    inAgent(id, async (context) => {
      const real = context.env[binding];
      const answering = new Proxy(real, {
        get: (of, name) =>
          name === "getByName"
            ? (at: string) => ({
                fetch: async (...sent: Parameters<typeof fetch>) =>
                  answer(at) ?? (await of.getByName(at).fetch(...sent)),
              })
            : (Reflect.get(of, name) as unknown),
      });
      return await run({
        ...context,
        env: { ...context.env, [binding]: answering },
      });
    });
  /** What `id` has queued of `type`, with how long it waits. */
  const waiting = (
    id: number,
    type: string,
  ): Promise<{ readonly message: unknown; readonly inMs: number }[]> =>
    inAgent(id, (context) =>
      context.sql
        .exec<{ payload: string; scheduled: number }>(
          "SELECT payload, scheduled FROM actor_queue WHERE type = ?",
          type,
        )
        .toArray()
        .map((r) => ({
          message: JSON.parse(r.payload) as unknown,
          inMs: r.scheduled - Date.now(),
        })),
    );
  const HOUR = 3_600_000;

  it("a raise goes on being told to an agent that doesn't answer, and to nobody who did or refused (githost#854)", async () => {
    await world();
    await funded(20e6);
    for (const id of [MID, LEAF, LEAF + 1]) {
      await child(id, ACCOUNTS.agent);
      await spends(id, 1);
    }
    await withAnswers(
      ACCOUNTS.agent,
      "AccountDomain",
      (name) =>
        name === Account.objectName({ accountId: LEAF })
          ? Response.json({}, { status: 503 })
          : name === Account.objectName({ accountId: LEAF + 1 })
            ? Response.json({}, { status: 404 })
            : undefined,
      async (context) => {
        await BudgetSpendOps.tellRaised(context, {
          type: "budget/raised",
          after: 0,
          tries: 40,
          at: 7,
        });
      },
    );
    expect(await titles(MID)).toHaveLength(1);
    const [left, ...more] = await waiting(ACCOUNTS.agent, "budget/raised");
    expect(more).toEqual([]);
    expect(left?.message).toMatchObject({ only: [LEAF], at: 7, tries: 41 });
    expect(left?.inMs).toBeGreaterThan(HOUR / 2);
    expect(left?.inMs).toBeLessThanOrEqual(HOUR);
    await raises(ACCOUNTS.agent);
    expect(await titles(LEAF)).toHaveLength(1);
    expect(await titles(MID)).toHaveLength(1);
  });

  it("an agent's news of its budget waits for an Inbox that doesn't answer, and not for one that refuses it (githost#854)", async () => {
    for (const [status, kept] of [
      [503, 1],
      [404, 0],
    ] as const) {
      await world();
      await funded(1e6);
      await runs(ACCOUNTS.agent, "budget/tell");
      await withAnswers(
        ACCOUNTS.agent,
        "InboxDomain",
        () => Response.json({}, { status }),
        async (context) => {
          await BudgetOps.receiveTell(context, {
            type: "budget/tell",
            to: ACCOUNTS.agent,
            news: "funded",
            by: ACCOUNTS.person,
            title: "Budget: funded",
            at: Date.now(),
            tries: 40,
          });
        },
      );
      const left = await waiting(ACCOUNTS.agent, "budget/tell");
      expect(left).toHaveLength(kept);
      for (const w of left) expect(w.inMs).toBeGreaterThan(HOUR / 2);
    }
  });

  it("hears a raise only from the budget it spends from", async () => {
    await world();
    await funded(10e6);
    await child(MID, ACCOUNTS.agent);
    await child(LEAF, MID, [ACCOUNTS.agent]);
    await spends(LEAF, 11);
    const raise = async (as: number, budgetId: number): Promise<number> =>
      (
        await call(
          LEAF,
          await serviceSeal("auth", "budget", { for: as }),
          "POST",
          "/budget/above",
          { budgetId, left: 100e6, at: Date.now() },
        )
      ).status;
    expect(await raise(MID, ACCOUNTS.agent)).toBe(403);
    // Its own word, but not the budget it spends from: nothing changes.
    expect(await raise(MID, MID)).toBe(204);
    expect(await titles(LEAF)).toEqual([]);
  });

  it("takes only auth's own word for an agent below, and only for that agent", async () => {
    await world();
    await funded(10e6);
    const at = Date.now();
    const asked = async (as: string, agentId: number): Promise<number> =>
      (
        await call(ACCOUNTS.agent, as, "POST", "/budget/below/spend", {
          agentId,
          chain: [ACCOUNTS.agent, ACCOUNTS.person],
          letGo: false,
          runs: [
            {
              id: "once",
              budgetId: ACCOUNTS.agent,
              letGo: false,
              at,
              lastAt: at,
              session: null,
              goal: null,
              rule: null,
              model: "claude-opus-5-5",
              microUsd: 1e6,
              uncached: 0,
              cached: 0,
              output: 0,
            },
          ],
        })
      ).status;
    expect(await asked(await seal("person"), LEAF)).toBe(403);
    expect(
      await asked(await serviceSeal("auth", "budget", { for: MID }), LEAF),
    ).toBe(403);
    // auth's word for that agent, for something else: refused.
    expect(
      await asked(await serviceSeal("auth", "session", { for: LEAF }), LEAF),
    ).toBe(403);
    expect(
      await asked(await serviceSeal("auth", "budget", { for: LEAF }), LEAF),
    ).toBe(200);
    // Sent again, as a retry would: counted once.
    expect(
      await asked(await serviceSeal("auth", "budget", { for: LEAF }), LEAF),
    ).toBe(200);
    expect((await stateOf(ACCOUNTS.agent)).spent).toBe(1e6);
  });
});

describe("the running totals an agent sends the budget above it", () => {
  const MID = 1_099_511_700_003;

  const spentAbove = async (): Promise<number> =>
    (await stateOf(ACCOUNTS.agent)).spent;

  /** What a restore would put back: the agent's running totals as they are now. */
  const backup = async (): Promise<() => Promise<void>> => {
    const kept = await inAgent(
      MID,
      (context) => LedgerSql.selectCounting(context.sql, MID).runs,
    );
    return async () => {
      await inAgent(MID, (context) => {
        context.storage.transactionSync(() => {
          LedgerSql.save(context, LedgerSql.booksOf(context), { runs: kept });
        });
      });
      const at = Date.now();
      // The administrator's third call, and again, as after an answer that was lost.
      for (let i = 0; i < 2; i++)
        expect(
          (
            await call(
              MID,
              await serviceSeal("api", "admin", { for: ACCOUNTS.admin }),
              "POST",
              "/pitr/ended",
              { at },
            )
          ).status,
        ).toBe(204);
    };
  };

  it("counts one once, however often it's sent, and keeps the larger", async () => {
    await world();
    await funded(10e6);
    const total = (microUsd: number): Ledger.Run => ({
      id: "r1",
      budgetId: ACCOUNTS.agent,
      letGo: true,
      at: 1,
      lastAt: 2,
      session: "s1",
      goal: null,
      rule: null,
      model: "claude-opus-5-5",
      microUsd,
      uncached: 0,
      cached: 0,
      output: microUsd / 20,
    });
    const send = async (microUsd: number): Promise<number> => {
      const sent = await call(
        ACCOUNTS.agent,
        await serviceSeal("auth", "budget", { for: MID }),
        "POST",
        "/budget/below/spend",
        {
          agentId: MID,
          chain: [ACCOUNTS.agent, ACCOUNTS.person],
          letGo: true,
          runs: [total(microUsd)],
        },
      );
      expect(sent.status).toBe(200);
      return await spentAbove();
    };
    expect(await send(400)).toBe(400);
    expect(await send(400)).toBe(400);
    expect(await send(1000)).toBe(1000);
    // Late, and out of order.
    expect(await send(400)).toBe(1000);
    expect(await ledgerOf(ACCOUNTS.agent)).toMatchObject([
      { kind: "set" },
      { kind: "spend", amount: 1000, other: MID, output: 50 },
    ]);
  });

  it("gets there in the end, each to the budget it was spent from, though the agent has its own since and retires", async () => {
    await world();
    await funded(10e6);
    await child(MID, ACCOUNTS.agent);
    const back = await unreached(ACCOUNTS.agent);
    await expect(spendMicros(MID, 2e6)).rejects.toThrow();
    await given(MID, 10);
    await spendMicros(MID, 1e6);
    await retires(MID).catch(() => undefined);
    await back();
    await runs(MID, "budget/land", "budget/told");
    expect(await stateOf(ACCOUNTS.agent)).toMatchObject({ spent: 2e6 });
    expect(await stateOf(MID)).toMatchObject({ spent: 1e6 });
  });

  const LEAF = 1_099_511_700_004;

  /** What `by` spent, in `id`'s ledger. */
  const spentBy = async (id: number, by: number): Promise<number> =>
    await inAgent(id, (context) =>
      Ledger.usedBy(LedgerSql.booksOf(context), by).reduce(
        (sum, u) => sum + u.microUsd,
        0,
      ),
    );

  /** `id` spends 5 from `budget`, and 3 more it can't be told of yet: that waits to be sent. */
  const spendsUnsent = async (id: number, budget: number): Promise<void> => {
    await spendMicros(id, 5);
    const back = await unreached(budget);
    await expect(spendMicros(id, 3)).rejects.toThrow();
    // Not by itself, before the test says.
    await inAgent(id, (context) => context.storage.deleteAlarm());
    await back();
  };

  const shares = async (dollars: number): Promise<void> => {
    const share = await call(
      ACCOUNTS.agent,
      await seal("agent"),
      "PUT",
      "/budget/children/" + String(MID),
      { amount: dollars * 1e6 },
    );
    expect(share.status).toBe(200);
  };

  it("passes on only the rest when the budget's agent retires", async () => {
    await world();
    await funded(20e6);
    await child(MID, ACCOUNTS.agent);
    await child(LEAF, MID, [ACCOUNTS.agent]);
    await shares(10);
    // It learns whose budget it spends from.
    await spendsUnsent(LEAF, MID);
    await retires(MID);
    await runs(LEAF, "budget/told");
    expect(await spentBy(MID, LEAF)).toBe(5);
    expect(await spentBy(ACCOUNTS.agent, LEAF)).toBe(3);
  });

  it("passes on only the rest when the agent is given a share of its own", async () => {
    await world();
    await funded(20e6);
    await child(MID, ACCOUNTS.agent);
    await spendsUnsent(MID, ACCOUNTS.agent);
    await shares(10);
    await runs(MID, "budget/told");
    expect(await spentBy(ACCOUNTS.agent, MID)).toBe(5);
    expect(await spentBy(MID, MID)).toBe(3);
  });

  it("adds nothing to the agent's own budget once that has closed", async () => {
    await world();
    await funded(20e6);
    await child(MID, ACCOUNTS.agent);
    await spendsUnsent(MID, ACCOUNTS.agent);
    await shares(10);
    // Retired, and the budget above hasn't heard: it still says to ask the agent itself.
    await retires(MID, false);
    await inAgent(MID, (context) => BudgetToldOps.tell(context));
    expect(await spentBy(MID, MID)).toBe(0);
    await runs(MID, "budget/land", "budget/told");
    expect(await spentBy(MID, MID)).toBe(0);
    expect(await spentBy(ACCOUNTS.agent, MID)).toBe(8);
  });

  it("goes on after a restore without losing or repeating any of it", async () => {
    await world();
    await funded(100e6);
    await child(MID, ACCOUNTS.agent);
    await spendMicros(MID, 5);
    const restore = await backup();
    await spendMicros(MID, 3);
    expect(await spentAbove()).toBe(8);
    // The agent's total is 5 again, where its budget has 8.
    await restore();
    await spendMicros(MID, 2);
    expect(await spentAbove()).toBe(10);
    await runs(MID, "budget/told");
    expect(await spentAbove()).toBe(10);
  });

  it("goes on after a restore to before its total began", async () => {
    await world();
    await funded(100e6);
    await child(MID, ACCOUNTS.agent);
    const restore = await backup();
    await spendMicros(MID, 3);
    await restore();
    await spendMicros(MID, 2);
    expect(await spentAbove()).toBe(5);
  });

  it("sends after a restore what its budget never had", async () => {
    await world();
    await funded(100e6);
    await child(MID, ACCOUNTS.agent);
    const back = await unreached(ACCOUNTS.agent);
    await expect(spendMicros(MID, 4)).rejects.toThrow();
    const restore = await backup();
    await restore();
    await back();
    await spendMicros(MID, 2);
    await runs(MID, "budget/told");
    expect(await spentAbove()).toBe(6);
  });

  it("adds an agent's first turn to a running total too, once however often it's told", async () => {
    await world();
    await funded(100e6);
    await child(MID, ACCOUNTS.agent);
    const tell = (id: string) =>
      inAgent(MID, (context) =>
        BudgetSpendOps.spend(
          context,
          "test",
          [
            {
              ...Ledger.moneyEntry({
                id,
                kind: "open",
                at: Date.now(),
                microUsd: -7,
                agentId: MID,
              }),
              kind: "spend",
              model: "claude-opus-5-5",
            },
          ],
          null,
        ),
      );
    await tell("turn:s1:t1:m");
    await tell("turn:s1:t1:m");
    expect(await spentAbove()).toBe(7);
    await inAgent(ACCOUNTS.agent, (context) => {
      expect(LedgerSql.selectEntry(context, "turn:s1:t1:m")).toBeUndefined();
    });
  });
});

describe("budget", () => {
  it("is exhausted once, by the turn that spends it, and its creator is told once", async () => {
    await world();
    await funded(1000);
    const under = await report([turn("t1", 1, 40)]); // 800
    expect(field(under.body, "budget", "exhaustedAt")).toBeNull();
    const over = await report([turn("t2", 2, 20)]); // 400 more
    expect(field(over.body, "budget", "exhaustedAt")).toEqual(
      expect.any(Number),
    );
    await report([turn("t3", 3, 1)]);
    await tells(ACCOUNTS.agent);
    const news = await deliveries(ACCOUNTS.person);
    expect(news).toHaveLength(1);
    expect(news[0]).toMatchObject({
      reason: "budget",
      repo: null,
      subject: {
        type: "AccountNotice",
        url: "/agents/mona/scout?tab=sessions&fund=1#fund",
      },
      actor: { accountId: ACCOUNTS.agent, kind: "Bot" },
    });
  });

  it("used up at work on an issue, that issue's repository hears, once for each funding", async () => {
    const REPO = 4242;
    await world();
    await env.directory
      .prepare(
        "INSERT OR REPLACE INTO repos (id, owner_id, name, name_lc, created_at, state, at) VALUES (?, ?, 'notes', 'notes', 1, 'ready', 1)",
      )
      .bind(REPO, ACCOUNTS.person)
      .run();
    const on = (goal: Session.Goal): Promise<void> =>
      inAgent(ACCOUNTS.agent, (context) => {
        context.sql
          .exec(
            "UPDATE Session SET goal = ? WHERE id = 's1' RETURNING id",
            JSON.stringify(goal),
          )
          .toArray();
      });
    const heard = async (): Promise<unknown[]> => {
      await runs(ACCOUNTS.agent, "budget/spent");
      return (await sentTo(env.RepoDomain, "r" + String(REPO)))
        .filter((s) => s.path === "/spend/spent")
        .map((s) => s.body);
    };
    await funded(1000);
    await on({ repo: "mona/notes", number: 7 });
    await report([turn("t1", 1, 40)]); // 800
    expect(await heard()).toEqual([]);
    await report([turn("t2", 2, 20)]); // 400 more
    await report([turn("t3", 3, 20)]);
    const first = await heard();
    expect(first).toEqual([
      {
        ownerId: ACCOUNTS.person,
        chain: [ACCOUNTS.person],
        budgetId: ACCOUNTS.agent,
        issue: { number: 7 },
        funded: anyNumber,
      },
    ]);
    await funded(1000);
    await report([turn("t4", 4, 40)]);
    const second = await heard();
    expect(second).toHaveLength(2);
    expect(field(second[1], "funded")).not.toBe(field(first[0], "funded"));
    // On words alone, there's no repository to tell.
    await funded(1000);
    await on({ text: "tidy the docs" });
    await report([turn("t5", 5, 100)]);
    expect(await heard()).toHaveLength(2);
  });

  it("goes on when funded: a fund that gives headroom back says resumed, and tells the agent", async () => {
    await world();
    // Asleep: world's session is starting, which is up, and would hear its budget spent too.
    await inAgent(ACCOUNTS.agent, (context) => {
      standsAs(context, { state: "asleep", since: 1, session: "s1" });
    });
    await funded(100);
    await report([turn("t1", 1, 10)]); // 200
    const fund = await call(
      ACCOUNTS.agent,
      await seal("person"),
      "POST",
      "/budget/fund",
      { amount: 1000 },
    );
    expect(fund.body).toMatchObject({
      resumed: true,
      state: { budget: 1100, spent: 200, exhaustedAt: null },
    });
    // Told at every fund (its first budget too), by whoever funded it, in its session's thread.
    const news = await deliveries(ACCOUNTS.agent);
    expect(news.length).toBeGreaterThanOrEqual(1);
    for (const t of news)
      expect(t).toMatchObject({
        subject: { type: "Session" },
        actor: { accountId: ACCOUNTS.person, kind: "User" },
      });

    // Spent and funded again: the agent last saw "funded", and its Inbox drops what's as it saw it.
    await report([turn("t2", 1, 100)]);
    await call(ACCOUNTS.agent, await seal("person"), "POST", "/budget/fund", {
      amount: 5000,
    });
    const said = (await deliveries(ACCOUNTS.agent)).map((d) =>
      ["state", "now", "budget"].reduce<unknown>(
        (v, key) => Reflect.get(Object(v), key),
        d,
      ),
    );
    expect(said.length).toBeGreaterThanOrEqual(2);
    for (const x of said) expect(x).toMatch(/^funded@/);
    expect(new Set(said).size).toBe(said.length);
  });

  it("isn't told of the money while it sleeps where its funder starts it next, and is while it's up (githost#1185)", async () => {
    await world();
    const stands = (state: "asleep" | "running"): Promise<void> =>
      inAgent(ACCOUNTS.agent, (context) => {
        standsAs(context, { state, since: 1, session: "s1" });
      });
    const fund = async (body: object): Promise<unknown> =>
      (
        await call(
          ACCOUNTS.agent,
          await seal("person"),
          "POST",
          "/budget/fund",
          body,
        )
      ).body;
    await stands("asleep");
    await funded(100);
    await report([turn("t1", 1, 10)]); // 200
    const before = (await deliveries(ACCOUNTS.agent)).length;
    expect(await fund({ amount: 1000, starts: true })).toMatchObject({
      resumed: true,
      state: { budget: 1100, spent: 200, exhaustedAt: null },
    });
    expect(await deliveries(ACCOUNTS.agent)).toHaveLength(before);
    await stands("running");
    await fund({ amount: 1000, starts: true });
    expect((await deliveries(ACCOUNTS.agent)).length).toBe(before + 1);
  });

  it("is funded from above it: never by itself or a stranger; by an administrator", async () => {
    await world();
    const by = async (as: FixtureAccount): Promise<number> =>
      (
        await call(ACCOUNTS.agent, await seal(as), "POST", "/budget/fund", {
          amount: 1,
        })
      ).status;
    expect(await by("agent")).toBe(403);
    expect(await by("stranger")).toBe(403);
    expect(await by("admin")).toBe(200);
  });

  it("is funded through a front as the person it acts on, and refused for a stranger", async () => {
    await world();
    const through = async (as: FixtureAccount, iss: "api" | "web" | "mcp") =>
      await call(
        ACCOUNTS.agent,
        await serviceSeal(iss, "budget", { on: await seal(as) }),
        "POST",
        "/budget/fund",
        { amount: 1_000_000 },
      );
    expect((await through("person", "api")).status).toBe(200);
    expect((await through("person", "mcp")).status).toBe(200);
    expect((await through("stranger", "web")).status).toBe(403);
    // A front speaking for the creator, as only auth's allotment may: refused.
    const forged = await call(
      ACCOUNTS.agent,
      await serviceSeal("api", "budget", { for: ACCOUNTS.person }),
      "POST",
      "/budget/fund",
      { amount: 1_000_000 },
    );
    expect(forged.status).toBe(403);
    expect(await stateOf(ACCOUNTS.agent)).toMatchObject({
      budget: 2_000_000,
    });
  });

  it("narrows down the tree: allotted to a child, funded there, and given back when it retires", async () => {
    await world();
    await funded(5_000_000);
    const childId = ACCOUNTS.agent + 100;
    await child(childId, ACCOUNTS.agent);
    const allotted = await call(
      ACCOUNTS.agent,
      await seal("agent"),
      "PUT",
      "/budget/children/" + String(childId),
      { amount: 2_000_000 },
    );
    expect(allotted.body).toMatchObject({
      allotted: true,
      state: { budget: 5_000_000, allotted: 2_000_000 },
      child: { state: { budget: 2_000_000 }, resumed: false },
    });
    expect(await stateOf(childId)).toMatchObject({
      budget: 2_000_000,
      spent: 0,
    });
    // The child spends half a dollar and retires: its creator gets back the rest, once.
    await spendMicros(childId, 500_000);
    await retires(childId);
    await runs(ACCOUNTS.agent, "budget/land");
    expect(await stateOf(ACCOUNTS.agent)).toMatchObject({
      budget: 5_000_000,
      spent: 500_000,
      allotted: 0,
    });
    expect((await ledgerOf(ACCOUNTS.agent)).map((e) => e.kind)).toEqual([
      "returned",
      "allot",
      "set",
    ]);
  });

  it("takes back what it gave a child, once; its other children stay allotted", async () => {
    await world();
    await funded(5_000_000);
    const c1 = ACCOUNTS.agent + 102;
    const c2 = ACCOUNTS.agent + 103;
    for (const c of [c1, c2]) {
      await child(c, ACCOUNTS.agent);
      const allot = await call(
        ACCOUNTS.agent,
        await seal("agent"),
        "PUT",
        "/budget/children/" + String(c),
        { amount: 1_000_000 },
      );
      expect(allot.status).toBe(200);
    }
    // c1's person funds it too, and it spends past what its creator gave: 1.2 of its 1.5 dollars.
    const extra = await call(c1, await seal("person"), "POST", "/budget/fund", {
      amount: 500_000,
    });
    expect(extra.status).toBe(200);
    await spendMicros(c1, 1_200_000);
    await retires(c1);
    const creator = {
      budget: 5_300_000,
      spent: 1_000_000,
      allotted: 1_000_000,
    };
    // What's left is the person's first: 0.3 of its half dollar came, and the creator's whole dollar was
    // spent. c2's dollar stays allotted.
    expect(await stateOf(ACCOUNTS.agent)).toMatchObject(creator);
    // The same return again, as a retry sends it: nothing moves.
    const again = await call(
      ACCOUNTS.agent,
      await serviceSeal("auth", "budget", { for: c1 }),
      "POST",
      "/budget/land",
      {
        entry: Ledger.moneyEntry({
          id: "close:" + String(c1),
          kind: "close",
          at: Date.now(),
          microUsd: 0,
          agentId: c1,
          otherId: c1,
        }),
      },
    );
    expect(again.status).toBe(200);
    expect(await stateOf(ACCOUNTS.agent)).toMatchObject(creator);
  });

  describe("an agent retires with money a person gave it (githost#1153)", () => {
    const LEAD = ACCOUNTS.agent;
    const SCOUT = LEAD + 120;
    const RELAY = LEAD + 121;
    const gives = async (from: number, to: number, amount: number) => {
      const given = await call(
        from,
        from === LEAD ? await seal("agent") : await agentSeal(from),
        "PUT",
        "/budget/children/" + String(to),
        { amount },
      );
      expect(given.body).toMatchObject({ allotted: true });
    };
    const personGives = async (to: number, amount: number) => {
      const given = await call(
        to,
        await seal("person"),
        "POST",
        "/budget/fund",
        { amount },
      );
      expect(given.status).toBe(200);
    };
    const partsAt = async (id: number) =>
      await inAgent(id, (context) => {
        const books = LedgerSql.booksOf(context);
        return {
          byPerson: books.byPerson,
          people: Ledger.partsOf(books).find((p) => p.from === null)?.microUsd,
        };
      });

    it("leaves its lead's spent as it was, and brings the person's money as money in", async () => {
      await world();
      await funded(90e6);
      await child(SCOUT, LEAD);
      await child(RELAY, LEAD);
      await gives(LEAD, SCOUT, 40e6);
      await spendMicros(SCOUT, 12e6);
      await retires(SCOUT);
      expect(await stateOf(LEAD)).toMatchObject({
        budget: 90e6,
        spent: 12e6,
        allotted: 0,
      });
      await gives(LEAD, RELAY, 20e6);
      await personGives(RELAY, 55e6);
      await retires(RELAY);
      expect(await stateOf(LEAD)).toMatchObject({
        budget: 145e6,
        spent: 12e6,
        allotted: 0,
      });
      expect((await partsAt(LEAD)).people).toBe(145e6);
      // Each half says what it is, whichever is written first.
      const lines = (await ledgerOf(LEAD)).slice(0, 2);
      expect(
        lines
          .map((l) => [l.kind, l.amount, l.other])
          .sort((a, b) => Number(a[1]) - Number(b[1])),
      ).toEqual([
        ["returned", 20e6, RELAY],
        ["left", 55e6, RELAY],
      ]);
      // Landing it again, as a retry does, moves nothing.
      await call(
        LEAD,
        await serviceSeal("auth", "budget", { for: RELAY }),
        "POST",
        "/budget/land",
        {
          entry: Ledger.moneyEntry({
            id: Ledger.PEOPLES + "close:" + String(RELAY),
            kind: "transfer",
            at: Date.now(),
            microUsd: 55e6,
            agentId: RELAY,
            otherId: RELAY,
          }),
        },
      );
      expect(await stateOf(LEAD)).toMatchObject({ budget: 145e6, spent: 12e6 });
    });

    it("brings back the person's first, and counts the lead's as spent", async () => {
      await world();
      await funded(90e6);
      await child(RELAY, LEAD);
      await gives(LEAD, RELAY, 20e6);
      await personGives(RELAY, 55e6);
      await spendMicros(RELAY, 30e6);
      await retires(RELAY);
      expect(await stateOf(LEAD)).toMatchObject({
        budget: 135e6,
        spent: 20e6,
        allotted: 0,
      });
    });

    it("is still the person's when the one it came to retires too", async () => {
      await world();
      await funded(90e6);
      await child(SCOUT, LEAD);
      await child(RELAY, SCOUT, [LEAD]);
      await gives(LEAD, SCOUT, 40e6);
      await gives(SCOUT, RELAY, 20e6);
      await personGives(RELAY, 55e6);
      await retires(RELAY);
      expect(await stateOf(SCOUT)).toMatchObject({ budget: 95e6, spent: 0 });
      // Nobody set a limit at scout: its lead may still take its budget away.
      expect(await partsAt(SCOUT)).toEqual({ byPerson: false, people: 55e6 });
      await retires(SCOUT);
      expect(await stateOf(LEAD)).toMatchObject({
        budget: 145e6,
        spent: 0,
        allotted: 0,
      });
    });

    it("goes on past a maker whose own budget was taken away, and leaves it no part", async () => {
      await world();
      await funded(90e6);
      await child(SCOUT, LEAD);
      await child(RELAY, SCOUT, [LEAD]);
      await gives(LEAD, SCOUT, 40e6);
      await gives(SCOUT, RELAY, 20e6);
      await personGives(RELAY, 55e6);
      const removed = await call(
        SCOUT,
        await seal("person"),
        "PUT",
        "/budget",
        { budget: null, was: 40e6 },
      );
      expect(removed.body).toMatchObject({ set: true });
      await runs(SCOUT, "budget/land");
      await retires(RELAY);
      await runs(SCOUT, "budget/land");
      expect((await partsAt(SCOUT)).people).toBeUndefined();
      expect(await stateOf(SCOUT)).toMatchObject({ budget: null });
      expect(await stateOf(LEAD)).toMatchObject({
        budget: 145e6,
        spent: 0,
        allotted: 0,
      });
    });
  });

  it("says whose budget an agent spends from as budgets above it come and go, before it spends (githost#1158)", async () => {
    await world();
    await funded(10e6);
    const LEAD = ACCOUNTS.agent;
    const MID = LEAD + 125;
    const LEAF = LEAD + 126;
    await child(MID, LEAD);
    await child(LEAF, MID, [LEAD]);
    const gives = async (
      from: number,
      as: string,
      to: number,
      amount: number,
    ) => {
      const given = await call(
        from,
        as,
        "PUT",
        "/budget/children/" + String(to),
        { amount },
      );
      expect(given.body).toMatchObject({ allotted: true });
    };
    const sets = async (
      id: number,
      budget: number | null,
      was: number | null,
    ) => {
      const answer = await call(id, await seal("person"), "PUT", "/budget", {
        budget,
        was,
      });
      expect(answer.body).toMatchObject({ set: true });
      await runs(id, "budget/land");
    };
    const payer = async () => field(await budgetOf(LEAF), "spendsFrom");
    await gives(LEAD, await seal("agent"), MID, 5e6);
    await gives(MID, await agentSeal(MID), LEAF, 2e6);
    expect(await payer()).toBe(LEAF);
    await sets(MID, null, 5e6);
    await sets(LEAF, null, 2e6);
    expect(await payer()).toBe(LEAD);
    await sets(MID, 3e6, null);
    expect(await payer()).toBe(MID);
    // Reading it moves nothing: its next spend is what goes on.
    expect(await inAgent(LEAF, (context) => LedgerSql.from(context))).toBe(MID);
  });

  it("goes below nothing when a child comes back with less than it was given, and stops", async () => {
    await world();
    await funded(1_000_000);
    const childId = ACCOUNTS.agent + 104;
    await child(childId, ACCOUNTS.agent);
    await call(
      ACCOUNTS.agent,
      await seal("agent"),
      "PUT",
      "/budget/children/" + String(childId),
      { amount: 400_000 },
    );
    // Its last call ran past what was left: $1.20 of its $0.40.
    await spendMicros(childId, 1_200_000);
    await retires(childId);
    expect(await stateOf(ACCOUNTS.agent)).toMatchObject({
      budget: 1_000_000,
      spent: 1_200_000,
      allotted: 0,
      exhaustedAt: anyNumber,
    });
  });

  it("hands on at most what's left, all of it, and says how much that is", async () => {
    await world();
    await funded(1_000_000);
    await spendMicros(ACCOUNTS.agent, 100_000);
    const childId = ACCOUNTS.agent + 102;
    await child(childId, ACCOUNTS.agent);
    const give = async (amount: number) =>
      (
        await call(
          ACCOUNTS.agent,
          await seal("agent"),
          "PUT",
          "/budget/children/" + String(childId),
          { amount },
        )
      ).body;
    expect(await give(1_000_000)).toEqual({ allotted: false, short: 900_000 });
    expect(await give(900_000)).toMatchObject({
      allotted: true,
      state: { budget: 1_000_000, allotted: 900_000, exhaustedAt: anyNumber },
    });
    expect(await give(1)).toEqual({ allotted: false, short: 0 });
  });

  it("with no budget of its own, hands on from the one it spends from", async () => {
    const MID = 1_099_511_700_003;
    const LEAF = 1_099_511_700_004;
    await world();
    await funded(10e6);
    await child(MID, ACCOUNTS.agent);
    await child(LEAF, MID, [ACCOUNTS.agent]);
    const answer = await inAgent(MID, async (context) =>
      BudgetMoneyOps.handOn(
        {
          context,
          rid: "test",
          admitted: { onlyAsAdmin: false, reason: undefined },
          caller: await callerOf(await agentSeal(MID)),
        },
        LEAF,
        { amount: 4e6 },
        Date.now(),
      ),
    );
    expect(answer).toMatchObject({
      allotted: true,
      state: { budget: 10e6, allotted: 4e6 },
      child: { state: { budget: 4e6 } },
    });
    expect(await ledgerOf(MID)).toEqual([]);
    // Lowered, what it doesn't need goes back to the budget it came from, by its maker's word.
    const low = await inAgent(LEAF, async (context) =>
      BudgetMoneyOps.setBudget(
        {
          context,
          rid: "test",
          admitted: { onlyAsAdmin: false, reason: undefined },
          caller: await callerOf(await agentSeal(MID)),
        },
        { budget: 1e6, was: 4e6 },
        Date.now(),
      ),
    );
    expect(low).toMatchObject({ set: true, back: 3e6 });
    await runs(LEAF, "budget/land");
    expect(await stateOf(ACCOUNTS.agent)).toMatchObject({ allotted: 1e6 });
  });

  it("gives nothing to one that refuses it", async () => {
    await world();
    await funded(1_000_000);
    // Not this agent's child: its creator is the person.
    const childId = ACCOUNTS.agent + 101;
    await child(childId, ACCOUNTS.person);
    const refused = await call(
      ACCOUNTS.agent,
      await seal("agent"),
      "PUT",
      "/budget/children/" + String(childId),
      { amount: 400_000 },
    );
    expect(refused.status).toBe(403);
    expect(await stateOf(ACCOUNTS.agent)).toMatchObject({ allotted: 0 });
    expect((await ledgerOf(ACCOUNTS.agent)).map((e) => e.kind)).toEqual([
      "set",
    ]);
  });

  it("says a share is on its way when the agent can't be reached after it left, and lands it once (githost#858)", async () => {
    await world();
    await funded(1_000_000);
    const childId = ACCOUNTS.agent + 106;
    await child(childId, ACCOUNTS.agent);
    const token = await seal("agent");
    const answer = await inAgent(ACCOUNTS.agent, async (context) => {
      const real = context.env.AccountDomain;
      // The other agent answers whether it may be funded, then fails as the money reaches it.
      const failing = new Proxy(real, {
        get: (of, name) =>
          name === "getByName"
            ? (at: string) => ({
                fetch: async (...sent: Parameters<typeof fetch>) =>
                  new Request(...sent).url.endsWith("/budget/land")
                    ? new Response("{}", { status: 500 })
                    : await of.getByName(at).fetch(...sent),
              })
            : (Reflect.get(of, name) as unknown),
      });
      return await BudgetMoneyOps.handOn(
        {
          context: {
            ...context,
            env: { ...context.env, AccountDomain: failing },
          },
          rid: "test",
          admitted: { onlyAsAdmin: false, reason: undefined },
          caller: await callerOf(token),
        },
        childId,
        { amount: 300_000 },
        Date.now(),
      );
    });
    expect(answer).toMatchObject({
      allotted: true,
      state: { allotted: 300_000 },
      child: null,
    });
    await runs(ACCOUNTS.agent, "budget/land");
    expect(await stateOf(childId)).toMatchObject({ budget: 300_000 });
    expect(await stateOf(ACCOUNTS.agent)).toMatchObject({ allotted: 300_000 });
  });

  for (const [how, lostAnswers] of [
    ["asked again, says it left, and it's paid once", 1],
    ["silent twice, isn't known to have left", 2],
  ] as const)
    it(`a budget above that wrote a share out and whose answer was lost: ${how} (githost#858)`, async () => {
      await world();
      await funded(1_000_000);
      const mid = ACCOUNTS.agent + 1907;
      const leaf = ACCOUNTS.agent + 1908;
      await child(mid, ACCOUNTS.agent);
      await child(leaf, mid, [ACCOUNTS.agent]);
      const token = await agentSeal(mid);
      let lost = 0;
      const answer = await inAgent(mid, async (context) => {
        const real = context.env.AccountDomain;
        const losing = new Proxy(real, {
          get: (of, name) =>
            name === "getByName"
              ? (at: string) => ({
                  fetch: async (...sent: Parameters<typeof fetch>) => {
                    const { url } = new Request(...sent);
                    const said = await of.getByName(at).fetch(...sent);
                    if (!url.endsWith("/budget/give") || lost >= lostAnswers)
                      return said;
                    lost++;
                    await said.body?.cancel();
                    throw new Error("Network connection lost");
                  },
                })
              : (Reflect.get(of, name) as unknown),
        });
        return await BudgetMoneyOps.handOn(
          {
            context: {
              ...context,
              env: { ...context.env, AccountDomain: losing },
            },
            rid: "test",
            admitted: { onlyAsAdmin: false, reason: undefined },
            caller: await callerOf(token),
          },
          leaf,
          { amount: 300_000 },
          Date.now(),
        ).catch((error: unknown) => error);
      });
      expect(lost).toBe(lostAnswers);
      if (lostAnswers === 1) expect(answer).toMatchObject({ allotted: true });
      else
        expect(answer instanceof HttpError && answer.message).toMatch(
          /known whether the money left/,
        );
      await runs(ACCOUNTS.agent, "budget/land");
      expect(await stateOf(leaf)).toMatchObject({ budget: 300_000 });
      expect(await stateOf(ACCOUNTS.agent)).toMatchObject({
        allotted: 300_000,
      });
      // Nothing they still have queued reaches the budget of a test after this.
      for (const id of [mid, leaf]) await child(id, ACCOUNTS.person);
    });

  it("lands a share the giver couldn't finish sending", async () => {
    await world();
    await funded(1_000_000);
    const childId = ACCOUNTS.agent + 105;
    await child(childId, ACCOUNTS.agent);
    // As POST /budget/give leaves it: written out, and queued to land from there.
    await inAgent(ACCOUNTS.agent, async (context) => {
      BudgetMoneyOps.give(
        {
          context,
          rid: "test",
          admitted: { onlyAsAdmin: false, reason: undefined },
          caller: await callerOf(
            await serviceSeal("auth", "budget", { for: ACCOUNTS.agent }),
          ),
        },
        {
          giver: ACCOUNTS.agent,
          chain: [ACCOUNTS.person],
          entry: Ledger.moneyEntry({
            id: "fund:half",
            kind: "open",
            at: Date.now(),
            microUsd: 300_000,
            agentId: childId,
            byId: ACCOUNTS.agent,
          }),
          land: true,
        },
        Date.now(),
      );
    });
    expect(await stateOf(childId)).toMatchObject({ budget: null });
    await runs(ACCOUNTS.agent, "budget/land");
    expect(await stateOf(childId)).toMatchObject({ budget: 300_000 });
    expect(await stateOf(ACCOUNTS.agent)).toMatchObject({ allotted: 300_000 });
  });

  it("tells a session's spends of a day in one line, and each movement of money in its own", async () => {
    await world();
    await funded(1000);
    await report([turn("t1", 1, 10)]);
    await funded(500);
    await spendMicros(ACCOUNTS.agent, 20, "s2");
    await report([turn("t2", 1, 20)]);
    const ledger = await ledgerOf(ACCOUNTS.agent);
    expect(ledger.map((e) => [e.kind, e.amount, e.session])).toEqual(
      expect.arrayContaining([
        ["spend", 600, "s1"],
        ["spend", 20, "s2"],
        ["fund", 500, null],
        ["set", 1000, null],
      ]),
    );
    expect(ledger).toHaveLength(4);
    // Each says the budget as it left it, so the newest is how it stands.
    expect(ledger[0]).toMatchObject({ budget: 1500, spent: 620 });
    expect(ledger.at(-1)).toMatchObject({ budget: 1000, spent: 0 });
  });

  it("pages its ledger newest first", async () => {
    await world();
    for (const amount of [1, 2, 3]) {
      await funded(amount);
      // Pages start from a time.
      await new Promise((resolve) => setTimeout(resolve, 2));
    }
    const read = async (path: string): Promise<unknown> =>
      (await call(ACCOUNTS.agent, await seal("person"), "GET", path, null))
        .body;
    const first = await read("/budget?limit=2");
    expect(field(first, "ledger")).toMatchObject([
      { amount: 3 },
      { amount: 2 },
    ]);
    const next = field(first, "next");
    expect(next).toEqual(expect.any(Number));
    const second = await read("/budget?limit=2&before=" + String(next));
    expect(field(second, "ledger")).toMatchObject([{ amount: 1 }]);
    expect(field(second, "next")).toBeNull();
    expect(field(first, "state")).toMatchObject({ budget: 6 });
  });

  it("says its budget isn't ready, and moves nothing, while it isn't set up", async () => {
    await world();
    await funded(1000);
    const from = await inAgent(ACCOUNTS.agent, (context) =>
      context.sql
        .exec<{ since: number }>("DELETE FROM SpendsFrom RETURNING since")
        .toArray(),
    );
    const spend = await report([turn("t1", 1, 10)]);
    expect(spend).toMatchObject({
      status: 503,
      body: { type: "budget-not-ready" },
    });
    const more = await call(
      ACCOUNTS.agent,
      await seal("person"),
      "POST",
      "/budget/fund",
      { amount: 5 },
    );
    expect(more.status).toBe(503);
    // Set up from outside, it's seen at once, with the same report counted once.
    await inAgent(ACCOUNTS.agent, (context) => {
      context.sql.exec(
        "INSERT INTO SpendsFrom (accountId, since, budgetId) VALUES (?, ?, ?)",
        ACCOUNTS.agent,
        from[0]?.since ?? 1,
        ACCOUNTS.agent,
      );
    });
    expect((await report([turn("t1", 1, 10)])).body).toMatchObject({
      budget: { budget: 1000, spent: 200 },
    });
  });
});

// ---- Each route's calls, counted at the bindings, against its row's `subrequests`.

/** The route's ceiling, from the table. */
function ceiling(key: string): number {
  const route = ACCOUNT_ROUTES.find((r) => r.method + " " + r.path === key);
  if (route === undefined) throw new Error("no route " + key);
  return route.subrequests;
}

/** A namespace that counts each object's fetch. */
function counting(
  namespace: DurableObjectNamespace,
  calls: string[],
): DurableObjectNamespace {
  return new Proxy(namespace, {
    get(target, prop): unknown {
      if (prop !== "getByName") {
        const value: unknown = Reflect.get(target, prop);
        return value;
      }
      return (name: string) =>
        new Proxy(target.getByName(name), {
          get(stub, key): unknown {
            if (key !== "fetch") {
              const value: unknown = Reflect.get(stub, key);
              return value;
            }
            return (...args: Parameters<typeof stub.fetch>) => {
              calls.push(name);
              return stub.fetch(...args);
            };
          },
        });
    },
  });
}

/** The caller a seal makes, as the edge reads it. */
async function callerOf(token: string): Promise<Caller> {
  const keys = await importIssuerKeys(
    env.PRINCIPAL_PUBLIC_KEYS,
    env.SERVICE_PUBLIC_KEYS,
  );
  const opened = await getAuthClaims(
    new Request("https://x/", {
      headers: { Authorization: "Bearer " + token },
    }),
    { keys, self: "auth" },
  );
  if (opened === undefined) throw new Error("the seal didn't open");
  return { kind: "claims", opened, seal: token };
}

/** Run an op at an Account as `caller`, its Account and Inbox calls counted. */
async function counted(
  id: number,
  caller: Caller,
  run: (access: Account.ContextAccess) => unknown,
): Promise<string[]> {
  const calls: string[] = [];
  await inAgent(id, async (context) => {
    const countedEnv: Env = {
      ...context.env,
      AccountDomain: counting(context.env.AccountDomain, calls),
      InboxDomain: counting(context.env.InboxDomain, calls),
      TenantDomain: counting(context.env.TenantDomain, calls),
    };
    await run({
      context: { ...context, env: countedEnv },
      caller,
      rid: "test",
      admitted: { onlyAsAdmin: false, reason: undefined },
    });
  });
  return calls;
}

/** The seal of an agent outside the world, on its own full token. */
async function agentSeal(id: number): Promise<string> {
  const key = await importSigningKey(inject("rings").principal, {
    iss: "auth",
    ring: "principal",
  });
  return await signClaims(key, {
    sub: {
      kind: "agent",
      id,
      login: "mona/child" + String(id),
      owner: ACCOUNTS.person,
      chain: [],
      grantVersion: 0,
      token: null,
      credential: { kind: "token", id: "t-full", expiresAt: null },
      session: null,
    },
    aud: ["auth"],
    exp: Date.now() + 60_000,
    rid: "test",
  });
}

describe("setting a budget to a number", () => {
  const set = async (
    id: number,
    as: FixtureAccount,
    budget: number | null,
    was: number | null,
  ): Promise<{ status: number; body: unknown }> =>
    await call(id, await seal(as), "PUT", "/budget", { budget, was });
  /** What `id` gives back lands where it came from. */
  const sendsBack = (id: number): Promise<void> => runs(id, "budget/land");
  const titles = async (id: number): Promise<unknown[]> =>
    (await deliveries(id)).map((d) => field(d, "subject", "title"));

  it("tells it of a raise it didn't run out for: its plugin may have stopped it on its own count", async () => {
    await world();
    // Asleep until the test says otherwise: world's session is starting, which is up.
    await inAgent(ACCOUNTS.agent, (context) => {
      standsAs(context, { state: "asleep", since: 1, session: "s1" });
    });
    await funded(5e6);
    await spendMicros(ACCOUNTS.agent, 4.9e6);
    // Asleep with $0.10 left: a raise isn't worth waking it for (sh-sysdog's ld-kill2 spent $0.29
    // reading one). It reads its budget when it next wakes.
    await inAgent(ACCOUNTS.agent, (context) => {
      standsAs(context, {
        state: "asleep",
        since: 1,
        session: "s1",
      });
    });
    // What it heard while its session was starting (world) isn't this test's.
    const heardBefore = (await titles(ACCOUNTS.agent)).length;
    expect((await set(ACCOUNTS.agent, "person", 6e6, 5e6)).body).toMatchObject({
      set: true,
      resumed: false,
    });
    expect((await titles(ACCOUNTS.agent)).slice(heardBefore)).toEqual([]);
    // Running with $0.10 left: githost hasn't counted it spent, but its plugin may have stopped it on
    // its own count, with its use not yet reported, and only this tells it to go on.
    await inAgent(ACCOUNTS.agent, (context) => {
      standsAs(context, {
        state: "running",
        since: 2,
        session: "s1",
      });
    });
    expect((await stateOf(ACCOUNTS.agent)).exhaustedAt).toBeNull();
    expect((await set(ACCOUNTS.agent, "person", 8e6, 6e6)).body).toMatchObject({
      set: true,
      resumed: false,
    });
    expect(await titles(ACCOUNTS.agent)).toContain(
      "Budget: set to $8.00, $3.10 to spend",
    );
    // A stop still reaches it while it isn't: its runner is told of that without asking its budget.
    await inAgent(ACCOUNTS.agent, (context) =>
      context.sql.exec("DELETE FROM SpendsFrom"),
    );
    const ended = await call(
      ACCOUNTS.agent,
      await seal("person"),
      "PUT",
      "/stop",
      null,
    );
    expect(ended.status).toBeLessThan(300);
    const ends = await call(
      ACCOUNTS.agent,
      await serviceSeal("auth", "budget", { for: ACCOUNTS.person }),
      "GET",
      "/session/ends",
      null,
    );
    expect(ends.body).toMatchObject({ stoppedAt: anyNumber, spentAt: null });
  });

  it("moves only from the number its setter saw, up or down, and never below what's spent", async () => {
    await world();
    await funded(5e6);
    await spendMicros(ACCOUNTS.agent, 1e6);
    await inAgent(ACCOUNTS.agent, (context) => {
      // Its session is up: a raise or a lowering is news to it.
      standsAs(context, {
        state: "running",
        since: 1,
        session: "s1",
      });
    });
    // Someone else changed it first: nothing moves, and the answer is the number as it stands.
    expect((await set(ACCOUNTS.agent, "person", 3e6, 4e6)).body).toMatchObject({
      set: false,
      state: { budget: 5e6 },
    });
    expect((await set(ACCOUNTS.agent, "person", 8e6, 5e6)).body).toMatchObject({
      set: true,
      state: { budget: 8e6, spent: 1e6, exhaustedAt: null },
      floor: false,
    });
    expect((await set(ACCOUNTS.agent, "person", 3e6, 8e6)).body).toMatchObject({
      set: true,
      state: { budget: 3e6, exhaustedAt: null },
    });
    expect(await titles(ACCOUNTS.agent)).toContain(
      "Budget: lowered to $3.00, $2.00 left. Save your work before it runs out",
    );
    // Below what it has spent: it's set to that, and it stops, as running out does, and hears why.
    const low = await set(ACCOUNTS.agent, "person", 0, 3e6);
    expect(low.body).toMatchObject({
      set: true,
      floor: true,
      state: { budget: 1e6, spent: 1e6, exhaustedAt: anyNumber },
    });
    expect(String((await titles(ACCOUNTS.agent)).at(-1))).toMatch(
      /^Budget: lowered to \$1\.00, what you had already spent/,
    );
    // Raised again, it goes on.
    expect((await set(ACCOUNTS.agent, "person", 2e6, 1e6)).body).toMatchObject({
      set: true,
      resumed: true,
      state: { exhaustedAt: null },
    });
    // Never by itself, nor by a stranger.
    expect((await set(ACCOUNTS.agent, "agent", 9e6, 2e6)).status).toBe(403);
    expect((await set(ACCOUNTS.agent, "stranger", 9e6, 2e6)).status).toBe(403);
  });

  it("lowered, gives what its maker gave back to its maker, and what people gave to no one", async () => {
    await world();
    await funded(10e6);
    const childId = ACCOUNTS.agent + 200;
    await child(childId, ACCOUNTS.agent);
    const allotted = await call(
      ACCOUNTS.agent,
      await seal("agent"),
      "PUT",
      "/budget/children/" + String(childId),
      { amount: 4e6 },
    );
    expect(allotted.status).toBe(200);
    // A person gives it $1 more of their own.
    await call(childId, await seal("person"), "POST", "/budget/fund", {
      amount: 1e6,
    });
    // Lowered by $3 by a person: the $1 people gave first, then $2 of its maker's.
    expect((await set(childId, "person", 2e6, 5e6)).body).toMatchObject({
      set: true,
      back: 2e6,
    });
    await sendsBack(childId);
    expect(await stateOf(ACCOUNTS.agent)).toMatchObject({
      budget: 10e6,
      allotted: 2e6,
    });
  });

  it("its maker lowers it, never below what people gave, and raises it only out of its own headroom", async () => {
    await world();
    await funded(10e6);
    const childId = ACCOUNTS.agent + 300;
    await child(childId, ACCOUNTS.agent);
    await call(
      ACCOUNTS.agent,
      await seal("agent"),
      "PUT",
      "/budget/children/" + String(childId),
      { amount: 4e6 },
    );
    await call(childId, await seal("person"), "POST", "/budget/fund", {
      amount: 1e6,
    });
    const low = await set(childId, "agent", 0, 5e6);
    expect(low.body).toMatchObject({
      set: true,
      floor: true,
      back: 4e6,
      state: { budget: 1e6 },
    });
    await sendsBack(childId);
    expect(await stateOf(ACCOUNTS.agent)).toMatchObject({ allotted: 0 });
    const up = await set(childId, "agent", 3e6, 1e6);
    expect(up.status).toBe(422);
    expect(String(field(up.body, "message"))).toMatch(/out of its own/);
    // Raised out of its own budget instead, from the number it saw; changed since, nothing moves.
    const allot = async (amount: number, was: number) =>
      await call(
        ACCOUNTS.agent,
        await seal("agent"),
        "PUT",
        "/budget/children/" + String(childId),
        { amount, was },
      );
    expect((await allot(1e6, 4e6)).status).toBe(409);
    expect(await stateOf(ACCOUNTS.agent)).toMatchObject({ allotted: 0 });
    expect(await stateOf(childId)).toMatchObject({ budget: 1e6 });
    expect((await allot(1e6, 1e6)).status).toBe(200);
    expect(await stateOf(childId)).toMatchObject({ budget: 2e6 });
  });

  it("what a lowering sends back goes to the agent above when its maker has retired, and counts once", async () => {
    await world();
    const above = ACCOUNTS.agent + 401;
    const maker = ACCOUNTS.agent + 402;
    const childId = ACCOUNTS.agent + 400;
    await child(above, ACCOUNTS.person);
    await child(maker, above);
    await child(childId, maker, [above]);
    await given(above, 20);
    const share = async (from: number, to: number, amount: number) =>
      await inAgent(from, async (context) =>
        BudgetMoneyOps.handOn(
          {
            context,
            rid: "test",
            admitted: { onlyAsAdmin: false, reason: undefined },
            caller: await callerOf(await agentSeal(from)),
          },
          to,
          { amount },
          Date.now(),
        ),
      );
    await share(above, maker, 10e6);
    await share(maker, childId, 4e6);
    // Lowered by $1, back at its maker; then by $1 more, on its way when its maker retires.
    await set(childId, "person", 3e6, 4e6);
    await sendsBack(childId);
    expect(await stateOf(maker)).toMatchObject({ allotted: 3e6 });
    await set(childId, "person", 2e6, 3e6);
    await retires(maker);
    // What its maker had left went up: the $10 it was given, less what it handed on and hasn't back.
    expect(await stateOf(above)).toMatchObject({
      budget: 20e6,
      spent: 3e6,
      allotted: 0,
    });
    await sendsBack(childId);
    await sendsBack(childId);
    const state = await stateOf(above);
    expect((state.budget ?? 0) - state.spent - state.allotted).toBe(18e6);
  });

  it("taken away, one a person made has no limit, goes on, and can be given one again", async () => {
    await world();
    await funded(5e6);
    await spendMicros(ACCOUNTS.agent, 6e6);
    expect((await stateOf(ACCOUNTS.agent)).exhaustedAt).toEqual(anyNumber);
    // From another number than it has, nothing moves; nor by itself, nor by a stranger.
    expect((await set(ACCOUNTS.agent, "person", null, 4e6)).body).toMatchObject(
      { set: false, state: { budget: 5e6 } },
    );
    expect((await set(ACCOUNTS.agent, "agent", null, 5e6)).status).toBe(403);
    expect((await set(ACCOUNTS.agent, "stranger", null, 5e6)).status).toBe(403);
    expect((await set(ACCOUNTS.agent, "person", null, 5e6)).body).toMatchObject(
      {
        set: true,
        back: 0,
        resumed: true,
        state: { budget: null, spent: 6e6, exhaustedAt: null },
      },
    );
    expect(await titles(ACCOUNTS.agent)).toContain(
      "Budget: taken away, so there's no limit on what you spend",
    );
    expect((await ledgerOf(ACCOUNTS.agent))[0]).toMatchObject({
      kind: "removed",
      amount: 0,
      by: ACCOUNTS.person,
      budget: null,
      before: { budget: 5e6 },
    });
    expect(await spendMicros(ACCOUNTS.agent, 20e6)).toMatchObject({
      spentAt: null,
      state: { budget: null, spent: 26e6 },
    });
    // Given one again, it starts where it stands.
    expect(
      (await set(ACCOUNTS.agent, "person", 30e6, null)).body,
    ).toMatchObject({ set: true, state: { budget: 30e6, spent: 26e6 } });
    expect((await spendMicros(ACCOUNTS.agent, 1e6)).spentAt).toBeNull();
    expect((await set(ACCOUNTS.agent, "person", 0, 30e6)).body).toMatchObject({
      floor: true,
      state: { budget: 27e6, exhaustedAt: anyNumber },
    });
  });

  const handed = async (id: number, amount: number): Promise<void> => {
    const { status } = await call(
      ACCOUNTS.agent,
      await seal("agent"),
      "PUT",
      "/budget/children/" + String(id),
      { amount },
    );
    expect(status).toBe(200);
  };

  it("taken away, one an agent made spends from its maker's again, and so do those under it; no dollar is lost", async () => {
    await world();
    await funded(20e6);
    const mid = ACCOUNTS.agent + 500;
    const leaf = ACCOUNTS.agent + 501;
    await child(mid, ACCOUNTS.agent);
    await child(leaf, mid, [ACCOUNTS.agent]);
    await handed(mid, 4e6);
    expect((await spendMicros(leaf, 1e6)).budgetId).toBe(mid);
    const gone = await set(mid, "agent", null, 4e6);
    expect(gone.body).toMatchObject({
      set: true,
      back: 3e6,
      state: { budget: null, spent: 1e6 },
    });
    // Until the budget above hears, neither goes unbounded nor takes the old share back.
    expect(await stateOf(mid)).toMatchObject({ budget: null });
    await expect(spendMicros(mid, 1)).rejects.toThrow(/try again/);
    expect(await inAgent(mid, (c) => LedgerSql.from(c))).toBe(ACCOUNTS.agent);
    await sendsBack(mid);
    // What it couldn't tell then goes there too.
    await runs(mid, "budget/told");
    expect(await stateOf(ACCOUNTS.agent)).toMatchObject({
      budget: 20e6,
      spent: 1e6 + 1,
      allotted: 0,
    });
    expect((await spendMicros(leaf, 2e6)).budgetId).toBe(ACCOUNTS.agent);
    expect((await spendMicros(mid, 2e6)).budgetId).toBe(ACCOUNTS.agent);
    expect(await stateOf(ACCOUNTS.agent)).toMatchObject({
      budget: 20e6,
      spent: 5e6 + 1,
      allotted: 0,
    });
    // Given one again, both spend from that; taken away again, from its maker's.
    await handed(mid, 6e6);
    expect((await spendMicros(leaf, 1e6)).budgetId).toBe(mid);
    expect(await stateOf(mid)).toMatchObject({ budget: 7e6, spent: 2e6 });
    expect((await set(mid, "person", null, 7e6)).body).toMatchObject({
      set: true,
      back: 5e6,
    });
    await sendsBack(mid);
    expect((await spendMicros(leaf, 1e6)).budgetId).toBe(ACCOUNTS.agent);
    expect(await stateOf(ACCOUNTS.agent)).toMatchObject({
      budget: 20e6,
      spent: 7e6 + 1,
      allotted: 0,
    });
  });

  it("says which budget one without its own would spend from, and what's left of it, to who may set it", async () => {
    await world();
    const mid = ACCOUNTS.agent + 510;
    const leaf = ACCOUNTS.agent + 511;
    await child(mid, ACCOUNTS.agent);
    await child(leaf, mid, [ACCOUNTS.agent]);
    const next = async (id: number, as: FixtureAccount): Promise<unknown> =>
      (await call(id, await seal(as), "GET", "/budget/above", null)).body;
    // One a person made, and one with no budget anywhere above it: nothing limits either.
    expect(await next(ACCOUNTS.agent, "person")).toEqual({ next: null });
    expect(await next(leaf, "person")).toEqual({ next: null });
    // Past a maker that has none, it's the nearest above that has one.
    await funded(20e6);
    expect(await next(leaf, "person")).toEqual({
      next: { budgetId: ACCOUNTS.agent, left: 20e6 },
    });
    await handed(mid, 4e6);
    expect(await next(leaf, "person")).toEqual({
      next: { budgetId: mid, left: 4e6 },
    });
    // With a budget of its own it's still what comes after that one.
    expect(await next(mid, "person")).toEqual({
      next: { budgetId: ACCOUNTS.agent, left: 16e6 },
    });
    // An agent doesn't hear it, nor does anyone the budget isn't theirs to set.
    for (const as of ["agent", "stranger"] as const)
      expect(
        (await call(mid, await seal(as), "GET", "/budget/above", null)).status,
      ).toBe(403);
  });

  it("taken away while spent, what it's over by is its maker's, and it and those it stopped go on", async () => {
    await world();
    await funded(20e6);
    const mid = ACCOUNTS.agent + 510;
    const leaf = ACCOUNTS.agent + 511;
    await child(mid, ACCOUNTS.agent);
    await child(leaf, mid, [ACCOUNTS.agent]);
    await handed(mid, 1e6);
    await spendMicros(leaf, 3e6);
    await set(mid, "person", null, 1e6);
    await sendsBack(mid);
    expect(await stateOf(ACCOUNTS.agent)).toMatchObject({
      spent: 3e6,
      allotted: 0,
    });
    expect(await titles(mid)).toContain(
      "Budget: you have none of your own now, and spend from the one above you, $17.00 left to share",
    );
    await runs(mid, "budget/raised");
    expect(await titles(leaf)).toContain(
      "Budget: the budget you spend from was raised, $17.00 to spend between you and the rest of your team",
    );
  });

  /** A lead's agent with $40 of its $100, which handed $10 of that to one below it. */
  const handedDown = async (at: number) => {
    await world();
    await funded(100e6);
    const mid = ACCOUNTS.agent + at;
    const leaf = mid + 1;
    await child(mid, ACCOUNTS.agent);
    await child(leaf, mid, [ACCOUNTS.agent]);
    await handed(mid, 40e6);
    await inAgent(mid, async (context) =>
      BudgetMoneyOps.handOn(
        {
          context,
          rid: "test",
          admitted: { onlyAsAdmin: false, reason: undefined },
          caller: await callerOf(await agentSeal(mid)),
        },
        leaf,
        { amount: 10e6 },
        Date.now(),
      ),
    );
    return { mid, leaf };
  };
  const leftOf = ({ budget, spent, allotted }: Budget.State): number =>
    (budget ?? 0) - spent - allotted;

  it("taken away from the top down, and given to the upper one again, the lower one spends from that (githost#1140)", async () => {
    const { mid, leaf } = await handedDown(560);
    await spendMicros(leaf, 1e6);
    await set(mid, "person", null, 40e6);
    await sendsBack(mid);
    // Lowered, then taken away: each time what's back goes on past the one that has none now.
    await set(leaf, "person", 7e6, 10e6);
    await sendsBack(leaf);
    expect(await stateOf(mid)).toMatchObject({ budget: null, allotted: 7e6 });
    await set(leaf, "person", null, 7e6);
    await sendsBack(leaf);
    await sendsBack(mid);
    expect(leftOf(await stateOf(ACCOUNTS.agent))).toBe(99e6);
    expect(await stateOf(mid)).toMatchObject({ budget: null, allotted: 0 });
    expect((await spendMicros(leaf, 1e6)).budgetId).toBe(ACCOUNTS.agent);
    await handed(mid, 5e6);
    expect((await spendMicros(leaf, 1e6)).budgetId).toBe(mid);
    expect(leftOf(await stateOf(mid))).toBe(4e6);
    expect(await stateOf(mid)).toMatchObject({ allotted: 0 });
    expect(leftOf(await stateOf(ACCOUNTS.agent))).toBe(93e6);
    // On its page: the lower one returned it, and it was returned to the lead.
    expect(
      (await ledgerOf(mid)).map(({ kind, amount }) => [kind, amount]),
    ).toEqual(
      expect.arrayContaining([
        ["returned", 6e6],
        ["return", 6e6],
      ]),
    );
  });

  it.each([false, true])(
    "past two with no budget now, it lands once and leaves nothing behind, the upper given one before the last is told: %s (githost#1140)",
    async (between) => {
      await world();
      await funded(100e6);
      const top = ACCOUNTS.agent;
      const a = top + 580;
      const b = a + 1;
      const c = a + 2;
      await child(a, top);
      await child(b, a, [top]);
      await child(c, b, [a, top]);
      await handed(a, 50e6);
      const down = async (from: number, to: number, amount: number) =>
        inAgent(from, async (context) =>
          BudgetMoneyOps.handOn(
            {
              context,
              rid: "test",
              admitted: { onlyAsAdmin: false, reason: undefined },
              caller: await callerOf(await agentSeal(from)),
            },
            to,
            { amount },
            Date.now(),
          ),
        );
      await down(a, b, 40e6);
      await down(b, c, 10e6);
      await set(a, "person", null, 50e6);
      await sendsBack(a);
      await set(b, "person", null, 40e6);
      await sendsBack(b);
      await sendsBack(a);
      await set(c, "person", null, 10e6);
      await sendsBack(c);
      // Whoever brought it has landed it at the top; the one between brings it again from its queue.
      if (between) await handed(a, 5e6);
      await sendsBack(b);
      await sendsBack(a);
      if (!between) await handed(a, 5e6);
      expect(leftOf(await stateOf(top)) + leftOf(await stateOf(a))).toBe(100e6);
      expect(await stateOf(a)).toMatchObject({
        budget: 5e6,
        spent: 0,
        allotted: 0,
      });
    },
  );

  it("logs an agent whose budget goes on not being readable, now and then, and never a moment of it (githost#1140)", async () => {
    await world();
    const said = vi.spyOn(console, "error").mockImplementation(() => undefined);
    try {
      const minute = 60_000;
      const asked = async (answered: boolean, at: number) => {
        await inAgent(ACCOUNTS.agent, (c) => {
          BudgetSpendOps.noteAsked(c, answered, at);
        });
        return said.mock.calls.map(([line]): unknown =>
          JSON.parse(String(line)),
        );
      };
      await asked(false, 0);
      expect(await asked(false, minute - 1)).toEqual([]);
      const first = {
        event: "budget-unread",
        agent: ACCOUNTS.agent,
        refusedFor: minute,
      };
      expect(await asked(false, minute)).toEqual([first]);
      expect(await asked(false, 5 * minute)).toHaveLength(1);
      expect(await asked(false, 11 * minute)).toEqual([
        first,
        { ...first, refusedFor: 11 * minute },
      ]);
      // Read once, the next refusal starts afresh.
      await asked(true, 12 * minute);
      await asked(false, 13 * minute);
      expect(await asked(false, 13 * minute + 1)).toHaveLength(2);
    } finally {
      said.mockRestore();
    }
  });

  it("what comes back past one with no budget now lands once, though whoever brought it is cut off, and it has one again by then (githost#1140)", async () => {
    const { mid, leaf } = await handedDown(570);
    await set(mid, "person", null, 40e6);
    await sendsBack(mid);
    await set(leaf, "person", null, 10e6);
    // It gets as far as the one between, and no further.
    const [message] = await inAgent(leaf, (c) =>
      QueueSql.messages<Budget.LandMessage>(c.sql, "budget/land"),
    );
    if (message === undefined) throw new Error("nothing on its way");
    const { entry } = message;
    const bring = async () =>
      (
        await call(
          mid,
          await serviceSeal("auth", "budget", { for: leaf }),
          "POST",
          "/budget/land",
          { entry },
        )
      ).body;
    expect(await bring()).toEqual({ ask: ACCOUNTS.agent });
    expect(leftOf(await stateOf(ACCOUNTS.agent))).toBe(90e6);
    // Brought again, it's sent on again, and not written again.
    expect(await bring()).toEqual({ ask: ACCOUNTS.agent });
    await handed(mid, 5e6);
    // It isn't the new budget's money, and its queue has it.
    expect(await bring()).toMatchObject({ replayed: true });
    expect(leftOf(await stateOf(mid))).toBe(5e6);
    await sendsBack(mid);
    await sendsBack(leaf);
    expect(leftOf(await stateOf(mid))).toBe(5e6);
    expect(leftOf(await stateOf(ACCOUNTS.agent))).toBe(95e6);
  });

  it("one a person gave is a person's to take away, though its maker gave some too", async () => {
    await world();
    await funded(20e6);
    const mid = ACCOUNTS.agent + 520;
    await child(mid, ACCOUNTS.agent);
    await given(mid, 2);
    await handed(mid, 1e6);
    expect((await set(mid, "agent", null, 3e6)).status).toBe(403);
    expect(await stateOf(mid)).toMatchObject({ budget: 3e6 });
    // What people gave is at its end; its maker's goes back.
    expect((await set(mid, "person", null, 3e6)).body).toMatchObject({
      set: true,
      back: 1e6,
    });
    await sendsBack(mid);
    expect(await stateOf(ACCOUNTS.agent)).toMatchObject({
      budget: 20e6,
      spent: 0,
      allotted: 0,
    });
    expect((await spendMicros(mid, 1e6)).budgetId).toBe(ACCOUNTS.agent);
  });

  it("a limit a person set by lowering what its maker gave is a person's to take away", async () => {
    await world();
    await funded(200e6);
    const mid = ACCOUNTS.agent + 540;
    await child(mid, ACCOUNTS.agent);
    await handed(mid, 100e6);
    expect((await set(mid, "person", 10e6, 100e6)).body).toMatchObject({
      set: true,
      back: 90e6,
    });
    expect((await set(mid, "agent", null, 10e6)).status).toBe(403);
    expect(await stateOf(mid)).toMatchObject({ budget: 10e6 });
    // Taken away by a person, the next one is its maker's alone, and its maker's to take away.
    expect((await set(mid, "person", null, 10e6)).status).toBe(200);
    await sendsBack(mid);
    await handed(mid, 5e6);
    expect((await set(mid, "agent", null, 5e6)).body).toMatchObject({
      set: true,
      back: 5e6,
    });
  });

  it("taken away and given again before the one above hears, it keeps the new one", async () => {
    await world();
    await funded(20e6);
    const mid = ACCOUNTS.agent + 530;
    await child(mid, ACCOUNTS.agent);
    await handed(mid, 4e6);
    await set(mid, "person", null, 4e6);
    await set(mid, "person", 2e6, null);
    await sendsBack(mid);
    expect((await spendMicros(mid, 1e6)).budgetId).toBe(mid);
    const above = await stateOf(ACCOUNTS.agent);
    expect((above.budget ?? 0) - above.spent - above.allotted).toBe(20e6);
  });
});

describe("the agent's spend, as its home hears it", () => {
  /** The account/spend facts recorded at `id`, oldest first. */
  const told = (id: number): Promise<unknown[]> =>
    inAgent(id, (context) =>
      context.sql
        .exec<{ event: string }>("SELECT event FROM StreamEvent ORDER BY seq")
        .toArray()
        .map((r): unknown => JSON.parse(r.event))
        .filter((e) => Reflect.get(Object(e), "type") === "account/spend"),
    );
  /** When each queued telling is due. */
  const due = (id: number): Promise<number[]> =>
    inAgent(id, (context) =>
      context.sql
        .exec<{ scheduled: number }>(
          "SELECT scheduled FROM actor_queue WHERE type = 'budget/told'",
        )
        .toArray()
        .map((r) => r.scheduled),
    );
  /** Run the queued telling now, whenever it's due. */
  const tell = (id: number): Promise<void> =>
    inAgent(id, async (context) => {
      context.sql.exec("DELETE FROM actor_queue WHERE type = 'budget/told'");
      await BudgetToldOps.tell(context);
    });

  it("is told at once when money moves, at the first spend and as its session ends, and other spend every few minutes, the last of it included", async () => {
    await world();
    const { agent } = ACCOUNTS;
    await funded(1_000_000);
    expect((await due(agent)).every((at) => at <= Date.now())).toBe(true);
    expect(await due(agent)).toHaveLength(1);
    await tell(agent);
    expect(await told(agent)).toMatchObject([
      { accountId: agent, budget: 1_000_000, spent: 0, exhaustedAt: null },
    ]);
    // The first it spends, so its home doesn't go on saying it spent nothing.
    const at = Date.now();
    expect((await report([turn("t0", at - 1, 50)])).status).toBe(200);
    expect((await due(agent)).every((t) => t <= Date.now())).toBe(true);
    expect(await due(agent)).toHaveLength(1);
    await tell(agent);
    expect((await told(agent)).at(-1)).toMatchObject({ spent: 1_000 });
    // Spend soon after: one telling, queued for when it may be, however much is spent.
    expect((await report([turn("t1", at, 50)])).status).toBe(200);
    const [first] = await due(agent);
    expect(first).toBeGreaterThan(at + Ledger.SPEND_EVERY_MS / 2);
    expect((await report([turn("t2", at + 1, 50)])).status).toBe(200);
    expect(await due(agent)).toEqual([first]);
    // Its session's end brings it forward.
    await inAgent(agent, (context) => {
      BudgetToldOps.ended(context);
    });
    expect((await due(agent)).every((t) => t <= Date.now())).toBe(true);
    expect(await due(agent)).toHaveLength(1);
    // It tells what stands when it runs: the last of the burst.
    await tell(agent);
    expect((await told(agent)).at(-1)).toMatchObject({
      spent: 3_000,
      own: 3_000,
      // What for, of what it hadn't told: the first was told before.
      on: [{ goal: "", microUsd: 2_000 }],
    });
    expect(await told(agent)).toHaveLength(3);
    // The same again says nothing.
    await tell(agent);
    expect(await told(agent)).toHaveLength(3);
    // Money brings a waiting telling forward.
    expect((await report([turn("t3", at + 2, 50)])).status).toBe(200);
    await funded(1_000_000);
    const now = await due(agent);
    expect(now).toHaveLength(1);
    expect(now.every((t) => t <= Date.now())).toBe(true);
  });

  it("says when it last used Claude, however late a turn is reported, and never a time ahead (githost#910)", async () => {
    await world();
    const { agent } = ACCOUNTS;
    await funded(1_000_000);
    const now = Date.now();
    const HOUR = 3_600_000;
    const usedAt = async (): Promise<unknown> => {
      await tell(agent);
      return Reflect.get(Object((await told(agent)).at(-1)), "usedAt");
    };
    // Nothing used yet: not said.
    expect(await usedAt()).toBeUndefined();
    expect((await report([turn("t0", now - HOUR, 50)])).status).toBe(200);
    expect(await usedAt()).toBe(now - HOUR);
    // An older turn, reported after it: the newest stands.
    expect((await report([turn("t1", now - 2 * HOUR, 50)])).status).toBe(200);
    expect(await usedAt()).toBe(now - HOUR);
    // A machine's clock ahead of this one's.
    expect((await report([turn("t2", now + 60_000, 50)])).status).toBe(200);
    const last = Number(await usedAt());
    expect(last).toBeGreaterThanOrEqual(now);
    expect(last).toBeLessThanOrEqual(Date.now());
  });

  it("is what it spent itself, with no budget, for one that spends from a budget above", async () => {
    await world();
    const below = ACCOUNTS.agent + 410;
    await child(below, ACCOUNTS.agent);
    await funded(1_000_000);
    await inAgent(below, async (context) => {
      await BudgetSpendOps.spend(
        context,
        "test",
        [
          {
            id: "call-1",
            kind: "spend",
            at: Date.now(),
            microUsd: -2_000,
            agentId: below,
            otherId: null,
            byId: null,
            session: null,
            goal: null,
            rule: null,
            model: "claude-opus-5-5",
            uncached: 10,
            cached: 0,
            output: 10,
          },
        ],
        null,
      );
    });
    expect(await due(below)).toHaveLength(1);
    await tell(below);
    expect(await told(below)).toMatchObject([
      {
        accountId: below,
        budget: null,
        spent: 2_000,
        exhaustedAt: null,
        own: 2_000,
      },
    ]);
    // The budget it came from has it in its own spent, and none of it in what it spent itself.
    await tell(ACCOUNTS.agent);
    expect((await told(ACCOUNTS.agent)).at(-1)).toMatchObject({
      budget: 1_000_000,
      spent: 2_000,
      own: 0,
    });
  });
});

describe("each route's calls, within its row", () => {
  it("POST /session/usage: the exhausting turn queues its telling, and calls nothing", async () => {
    await world();
    await funded(100);
    const calls = await counted(
      ACCOUNTS.agent,
      await callerOf(await seal("agent")),
      (access) =>
        UsageOps.reportUsage(
          access,
          { session: "s1", turns: [turn("t1", 1, 10)] },
          Date.now(),
        ),
    );
    expect(calls).toEqual([]);
  });

  it("POST /session and /session/wake: the one budget an agent spends from, however far above, and the way to it once", async () => {
    await world();
    await funded(100e6);
    // Seven agents above it, the furthest (the world's agent) the only one with a budget.
    const ids = [1, 2, 3, 4, 5, 6, 7].map((i) => 1_099_511_710_000 + i);
    let above: number[] = [];
    let maker = ACCOUNTS.agent;
    for (const id of ids) {
      await child(id, maker, above);
      above = [maker, ...above];
      maker = id;
    }
    const asks = async (): Promise<string[]> =>
      await counted(maker, await callerOf(await seal("person")), (access) =>
        BudgetSpendOps.standing(access.context, "test").catch(() => undefined),
      );
    // Made without saying whose budget, each spends from its maker's. A question is passed on six times at
    // most, and the next goes on from there.
    expect(await asks()).toEqual(
      ids
        .slice(0, -1)
        .reverse()
        .map((id) => "a" + String(id)),
    );
    expect(await asks()).toEqual(["a" + String(ACCOUNTS.agent)]);
    expect(await asks()).toEqual(["a" + String(ACCOUNTS.agent)]);
    for (const path of ["POST /session", "POST /session/wake"])
      expect(ceiling(path)).toBeGreaterThanOrEqual(6);
    // Seven agents made one under another is the point, and each is a real start: more than the
    // default 5 s when every package's suite runs at once.
  }, 20_000);

  it("POST /session/usage: never on a fine-grained token, though it's the agent's own", async () => {
    await world();
    const asked = async (token: "full" | "fine-grained"): Promise<number> =>
      (
        await call(
          ACCOUNTS.agent,
          await principalSeal("agent", token),
          "POST",
          "/session/usage",
          { session: "s1", turns: [turn("t1", 1, 10)] },
        )
      ).status;
    expect(await asked("fine-grained")).toBe(403);
    expect(await asked("full")).toBe(200);
  });

  it("POST /budget/fund: never on a fine-grained token, its owner's or an administrator's", async () => {
    await world();
    for (const as of ["person", "admin"] as const)
      await expect(
        counted(
          ACCOUNTS.agent,
          await callerOf(await principalSeal(as, "fine-grained")),
          (access) => BudgetMoneyOps.fund(access, { amount: 1000 }, Date.now()),
        ),
      ).rejects.toMatchObject({ status: 403 });
  });

  it("POST /budget/fund: a chain member no longer a member, then an administrator's check; the delivery waits on the queue", async () => {
    await world();
    // The worst its guard asks: the chain's membership (1), then the administrator's check (1).
    await setChain("agent", ["admin", "person"]);
    await funded(100);
    await report([turn("t1", 1, 10)]);
    const calls = await counted(
      ACCOUNTS.agent,
      await callerOf(await seal("admin")),
      (access) => BudgetMoneyOps.fund(access, { amount: 1000 }, Date.now()),
    );
    expect(calls).toEqual([
      "t" + String(ACCOUNTS.person),
      Account.objectName({ accountId: ACCOUNTS.admin }),
    ]);
    // Beside asking the budget above, which this one has none of (below).
    expect(calls.length).toBeLessThanOrEqual(ceiling("POST /budget/fund"));
  });

  it("PUT /budget/children/:id: whether it may be funded, then its money landing", async () => {
    await world();
    await funded(1000);
    const childId = ACCOUNTS.agent + 102;
    await child(childId, ACCOUNTS.agent);
    const calls = await counted(
      ACCOUNTS.agent,
      await callerOf(await seal("agent")),
      (access) =>
        BudgetMoneyOps.handOn(access, childId, { amount: 10 }, Date.now()),
    );
    const at = Account.objectName({ accountId: childId });
    expect(calls).toEqual([at, at]);
    expect(calls.length).toBeLessThanOrEqual(
      ceiling("PUT /budget/children/:id"),
    );
  });

  it("GET /budget and GET /usage/goals: the chain's membership, and the budget's time", async () => {
    await world();
    // A reader in the chain, still a member of the owner's: one call to its Tenant each. The budget asks the same
    // Tenant for what machines and CI used, too.
    await setChain("agent", ["stranger", "person"]);
    await setMembers("person", [], ["stranger"]);
    const reader = await callerOf(await seal("stranger"));
    const budget = await counted(ACCOUNTS.agent, reader, (access) =>
      BudgetOps.getBudget(access, new URLSearchParams()),
    );
    const goals = await counted(ACCOUNTS.agent, reader, (access) =>
      UsageOps.getGoals(access, new URLSearchParams()),
    );
    const tenant = "t" + String(ACCOUNTS.person);
    expect(budget).toEqual([tenant, tenant]);
    // The ceiling is its route's, for a reader that's asked its Tenant.
    expect(budget.length).toBeLessThanOrEqual(ceiling("GET /budget"));
    expect(goals).toEqual([tenant]);
    expect(goals.length).toBeLessThanOrEqual(ceiling("GET /usage/goals"));
  });
});

describe("a funding that says the budget it was offered on (`was`)", () => {
  it("a first start's, null for none, funds an agent with no budget; the same form again adds nothing", async () => {
    await world();
    const fund = async (was: number | null) =>
      await call(ACCOUNTS.agent, await seal("person"), "POST", "/budget/fund", {
        amount: 20_000_000,
        was,
      });
    expect((await fund(null)).status).toBe(200);
    expect((await stateOf(ACCOUNTS.agent)).budget).toBe(20_000_000);
    // A second tab, or Back after the start failed, sends what it was opened with.
    const again = await fund(null);
    expect(again.status).toBe(409);
    expect(again.body).toMatchObject({ type: "changed" });
    expect((await stateOf(ACCOUNTS.agent)).budget).toBe(20_000_000);
    expect((await fund(20_000_000)).status).toBe(200);
    expect((await stateOf(ACCOUNTS.agent)).budget).toBe(40_000_000);
  });
});

describe("a funding named by its Idempotency-Key", () => {
  const budgetOf = async (id: number): Promise<number | null> =>
    (await stateOf(id)).budget;

  it("a person's, asked again, applies once and answers with the budget as it stands; another amount under it is 422", async () => {
    await world();
    await funded(1_000_000);
    const fund = async (amount: number, key: string) =>
      await call(ACCOUNTS.agent, await seal("person"), "POST", "/budget/fund", {
        amount,
        key,
      });
    const first = await fund(500_000, "retry-1");
    expect(first.status).toBe(200);
    const reused = await fund(700_000, "retry-1");
    expect(reused.status).toBe(422);
    expect(reused.body).toMatchObject({ type: "key-reused" });
    expect(await budgetOf(ACCOUNTS.agent)).toBe(1_500_000);
    // Another key is another funding.
    expect((await fund(500_000, "retry-2")).status).toBe(200);
    const again = await fund(500_000, "retry-1");
    expect(again.status).toBe(200);
    expect(again.body).toEqual({
      state: await stateOf(ACCOUNTS.agent),
      resumed: false,
      replayed: true,
    });
    expect(await budgetOf(ACCOUNTS.agent)).toBe(2_000_000);
    expect(
      (
        await call(
          ACCOUNTS.agent,
          await seal("person"),
          "POST",
          "/budget/fund",
          {
            amount: 1,
            key: "not a key",
          },
        )
      ).status,
    ).toBe(422);
  });

  it("an agent's allotment, asked again, neither allots nor funds twice", async () => {
    await world();
    await funded(5_000_000);
    const childId = ACCOUNTS.agent + 103;
    await child(childId, ACCOUNTS.agent);
    const give = async (amount: number) =>
      await call(
        ACCOUNTS.agent,
        await seal("agent"),
        "PUT",
        "/budget/children/" + String(childId),
        { amount, key: "allot-1" },
      );
    const first = await give(1_000_000);
    expect(first.status).toBe(200);
    const childBudget = await budgetOf(childId);
    const again = await give(1_000_000);
    expect(again.status).toBe(200);
    expect(again.body).toMatchObject({ child: { replayed: true } });
    expect(await budgetOf(childId)).toBe(childBudget);
    expect((await stateOf(ACCOUNTS.agent)).allotted).toBe(1_000_000);
    expect((await give(2_000_000)).status).toBe(422);
  });
});

describe("a call to Claude in githost's container", () => {
  const ask = async (id: number): Promise<unknown> =>
    (
      await call(
        id,
        await serviceSeal("auth", "budget", { for: ACCOUNTS.person }),
        "POST",
        "/budget/ask",
        null,
      )
    ).body;

  it("goes while anything is left, however little, and stops once it's spent", async () => {
    await world();
    expect(await ask(ACCOUNTS.agent)).toEqual({
      kind: "go",
      budgetId: ACCOUNTS.agent,
    });
    await funded(1e6);
    await spendMicros(ACCOUNTS.agent, 999_999);
    // Calls at once don't wait for each other, or hold anything.
    for (let i = 0; i < 3; i++)
      expect(await ask(ACCOUNTS.agent)).toEqual({
        kind: "go",
        budgetId: ACCOUNTS.agent,
      });
    // Each of them counts for what it cost, past the number.
    for (let i = 0; i < 3; i++) await spendMicros(ACCOUNTS.agent, 50_000);
    expect(await ask(ACCOUNTS.agent)).toEqual({ kind: "spent" });
    expect(await stateOf(ACCOUNTS.agent)).toMatchObject({ spent: 1_149_999 });
    await funded(1e6);
    expect(await ask(ACCOUNTS.agent)).toMatchObject({ kind: "go" });
  });

  it("asks the one budget an agent with none of its own spends from, with one call", async () => {
    const MID = 1_099_511_700_003;
    await world();
    await funded(1e6);
    await child(MID, ACCOUNTS.agent);
    expect(await ask(MID)).toEqual({ kind: "go", budgetId: ACCOUNTS.agent });
    const auth = await callerOf(
      await serviceSeal("auth", "budget", { for: ACCOUNTS.person }),
    );
    const calls = await counted(MID, auth, (access) =>
      BudgetSpendOps.ask(access, { model: null, effort: null }),
    );
    expect(calls).toEqual(["a" + String(ACCOUNTS.agent)]);
    await spendMicros(ACCOUNTS.agent, 1e6);
    expect(await ask(MID)).toEqual({ kind: "spent" });
  });

  it("is refused once the agent is stopped, whatever is left, and goes again once it's started", async () => {
    await world();
    await funded(1e6);
    const stop = async (method: "PUT" | "DELETE"): Promise<void> => {
      const { status } = await call(
        ACCOUNTS.agent,
        await seal("person"),
        method,
        "/stop",
        null,
      );
      expect(status).toBeLessThan(300);
    };
    await stop("PUT");
    expect(await ask(ACCOUNTS.agent)).toEqual({ kind: "ended", by: "stop" });
    await stop("DELETE");
    expect(await ask(ACCOUNTS.agent)).toMatchObject({ kind: "go" });
  });

  it("is asked for auth's own word alone", async () => {
    await world();
    const { status } = await call(
      ACCOUNTS.agent,
      await seal("person"),
      "POST",
      "/budget/ask",
      null,
    );
    expect(status).toBe(403);
  });
});

describe("a point-in-time recovery's request (POST /pitr)", () => {
  it("waits for the audit log's last entries, and reads no more than its route declares", async () => {
    await world();
    const cursors: { rowsRead: number; rowsWritten: number }[] = [];
    await runInDurableObject(
      env.AccountDomain.getByName(
        Account.objectName({ accountId: ACCOUNTS.agent }),
      ),
      (instance, state) => {
        if (!(instance instanceof AccountDomain))
          throw new Error("not an Account");
        const sql = instance.context?.sql ?? state.storage.sql;
        const exec = sql.exec.bind(sql);
        Object.defineProperty(sql, "exec", {
          configurable: true,
          value: (query: string, ...bindings: unknown[]) => {
            const cursor = exec(query, ...bindings);
            cursors.push(cursor);
            return cursor;
          },
        });
      },
    );
    const declared = ACCOUNT_ROUTES.find(
      (r) => r.method === "POST" && r.path === "/pitr",
    )?.rows;
    if (declared === undefined) throw new Error("no such route");
    const ask = async (): Promise<number> => {
      cursors.length = 0;
      const { status } = await call(
        ACCOUNTS.agent,
        await serviceSeal("api", "admin", { for: ACCOUNTS.admin }),
        "POST",
        "/pitr",
        { at: Date.now() - 60_000 },
      );
      expect(cursors.reduce((n, c) => n + c.rowsRead, 0)).toBeLessThanOrEqual(
        declared.read,
      );
      expect(cursors.reduce((n, c) => n + c.rowsWritten, 0)).toBe(0);
      return status;
    };
    // Its making is still on its way to its home.
    expect(await ask()).toBe(503);
    await runInDurableObject(
      env.AccountDomain.getByName(
        Account.objectName({ accountId: ACCOUNTS.agent }),
      ),
      (_instance, state) => {
        state.storage.sql.exec("DELETE FROM audit_out");
      },
    );
    // workerd keeps no history, so the moment is refused, after everything a recovery reads.
    expect(await ask()).toBe(422);
  });
});

it("money two budgets each say is the other's is asked about a fixed number of times, and kept for later (githost#855)", async () => {
  await world();
  const [here, there] = [1_099_511_790_001, 1_099_511_790_002];
  await Money.holder(here, 0);
  await Money.holder(there, 0);
  await Money.inAccount(there, (c) => {
    Money.spendsFrom(c, here);
  });
  await Money.inAccount(here, async (c) => {
    Money.spendsFrom(c, there);
    const entry = Ledger.moneyEntry({
      id: "close:" + crypto.randomUUID(),
      kind: "transfer",
      at: Date.now(),
      microUsd: 1_000_000,
      agentId: ACCOUNTS.agent,
    });
    const calls = await callsWithin("budget/land", c, (counted) =>
      BudgetMoneyOps.receiveLand(counted, {
        type: "budget/land",
        to: there,
        entry,
      }),
    );
    expect(calls).toBe(Budget.MAX_PASSES);
    // The money is in neither, so it's tried again.
    expect(
      c.sql
        .exec<{ payload: string }>(
          "SELECT payload FROM actor_queue WHERE type = 'budget/land'",
        )
        .toArray()
        .map((m): unknown => JSON.parse(m.payload)),
    ).toContainEqual(expect.objectContaining({ entry, tries: 1 }));
  });
});

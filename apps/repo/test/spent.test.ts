// Where the money went (githost/githost#388): what each agent spent itself, and on what, as its owner's
// Tenant adds it up from what the agents tell (account/spend), and GET /agents/spent answers it.
import { runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import type { DurableObjectState, SqlStorage } from "@cloudflare/workers-types";
import type { Principal } from "@githost/lib/claims";
import * as CreatorPath from "@githost/lib/creator-path";
import { beforeEach, describe, expect, it } from "vitest";
import tables from "../migrations/agent-spent/0001-tables.sql";
import below from "../migrations/agent-spent/0002-below.sql";
import last from "../migrations/agent-spent/0003-last.sql";
import type * as Ingest from "../src/tenant/ingest/ingest.ts";
import type * as Listing from "../src/tenant/listing/listing.ts";
import * as SpendOps from "../src/tenant/listing/spend-ops.ts";
import * as Spent from "../src/tenant/spent/spent.ts";
import * as SpentOps from "../src/tenant/spent/spent-ops.ts";
import type { TenantDomain } from "../src/tenant/tenant-domain.ts";
import { TENANT_ROUTES } from "../src/tenant/tenant-routes.ts";
import { reads } from "@githost/directory/d1";
import { applyDirectory } from "./directory.ts";
import { ACCOUNTS as A } from "./fixtures/fixture.ts";
import { TEST_KEYS } from "./keys.ts";
import { declared, rowsIn, rowsOf } from "./rows-of.ts";
import { testSeal } from "./seal.ts";

const DAY = 86_400_000;
const QUARTER = 900_000;
const tenant = () => env.TenantDomain.getByName("t" + String(A.person));
const LEAD = 2 ** 40 + 901;
const HELPER = 2 ** 40 + 902;

async function send(
  sub: Parameters<typeof testSeal>[0]["sub"],
  method: string,
  path: string,
  body: unknown = null,
): Promise<Response> {
  const seal = await testSeal({ iss: "auth", key: TEST_KEYS.authPrivate, sub });
  return tenant().fetch("https://tenant.local" + path, {
    method,
    headers: {
      Authorization: "Bearer " + seal,
      ...(body === null ? {} : { "Content-Type": "application/json" }),
    },
    ...(body === null ? {} : { body: JSON.stringify(body) }),
  });
}

async function serve(purpose: string, path: string, body: unknown = null) {
  const res = await send(
    { kind: "service", purpose, anonymous: true },
    path === "/" && body === null ? "DELETE" : "POST",
    path,
    body,
  );
  expect(res.status, path + " " + (await res.text())).toBeLessThan(300);
}

const person = (id: number): Principal => ({
  kind: "user",
  id,
  login: "someone",
  owner: null,
  chain: [],
  token: null,
  credential: { kind: "signed-in" },
  session: null,
  grantVersion: null,
});

const deliver = (id: number, events: readonly unknown[]) =>
  serve("replication", "/replication/deliver", {
    stream: { kind: "account", id },
    events,
  });

const made = (id: number, login: string, chain: readonly number[]) =>
  deliver(id, [
    {
      type: "account/created",
      seq: 1,
      at: 1,
      accountId: id,
      login: "mona/" + login,
      kind: "Bot",
      ownerId: A.person,
      name: "",
    },
    { type: "account/chain", seq: 2, at: 2, accountId: id, chain },
  ]);

/** Its running total is `own` now, and since it last told it spent `on`. */
const spent = (
  id: number,
  seq: number,
  own: number,
  on: readonly Spent.On[] | undefined,
) => {
  const event: Omit<Ingest.AccountSpendEvent, "on"> = {
    type: "account/spend",
    seq,
    at: seq,
    accountId: id,
    spent: own,
    budget: null,
    allotted: 0,
    exhaustedAt: null,
    own,
    ownSince: null,
  };
  return deliver(id, [on === undefined ? event : { ...event, on }]);
};

const within = <R>(run: (sql: SqlStorage) => R): Promise<R> =>
  runInDurableObject(tenant(), (_i: TenantDomain, s: DurableObjectState) =>
    run(s.storage.sql),
  );

const step = (at: number): Promise<void> =>
  runInDurableObject(tenant(), (instance: TenantDomain) => {
    const context = instance.initContext(reads(env.directory));
    if (context === undefined) throw new Error("no Tenant");
    SpendOps.step(context, at);
  });

/** The instants the days ending with the UTC day of `now` begin, and the last's end. */
const daysTo = (now: number, days: number): number[] =>
  Array.from(
    { length: days + 1 },
    (_, i) => (Math.floor(now / DAY) - days + 1 + i) * DAY,
  );

const sums = (goals: readonly Spent.Goal[]) =>
  goals.map((g) => [g.goal, g.microUsd]);

describe("where the money went", () => {
  beforeEach(async () => {
    await applyDirectory(env.directory);
    await serve("delete", "/");
    await serve("construct", "/", {
      tenantId: A.person,
      kind: "User",
      firstOwner: null,
    });
    await made(LEAD, "lead", [A.person]);
    await made(HELPER, "helper", [LEAD, A.person]);
  });

  it("says how it ends: what's left of every budget once, and who has none", async () => {
    const now = Date.now();
    const read = async () => {
      const res = await send(
        person(A.person),
        "GET",
        "/agents/spent?at=" + daysTo(now, 1).join(","),
      );
      expect(res.status).toBe(200);
      return (await res.json<Spent.Val>()).budgets;
    };
    const money = (
      id: number,
      seq: number,
      spentSoFar: number,
      budget: number | null,
      allotted: number,
    ) =>
      deliver(id, [
        {
          type: "account/spend",
          seq,
          at: seq,
          accountId: id,
          spent: spentSoFar,
          budget,
          allotted,
          exhaustedAt: null,
          own: spentSoFar,
          ownSince: null,
        },
      ]);
    const lead = { accountId: LEAD, login: "lead", stopped: false };
    // Neither has a budget: the lead is named though it never spent, and the one it made is limited by nothing but the lead.
    expect(await read()).toEqual({
      left: null,
      noLimit: { agents: 1, more: false, who: [lead] },
    });
    // $100, of which it spent 10 and gave the helper 40, who spent 15: 50 and 25.
    await money(LEAD, 3, 10, 100, 40);
    await money(HELPER, 3, 15, 40, 0);
    expect(await read()).toEqual({
      left: 75,
      noLimit: { agents: 0, more: false, who: [] },
    });
    // The lead's is taken away: the helper's still stands.
    await money(LEAD, 4, 10, null, 0);
    expect(await read()).toEqual({
      left: 25,
      noLimit: { agents: 1, more: false, who: [lead] },
    });
    // Stopped by itself, it leaves the helper running, which nothing limits once its budget goes too.
    const stop = (top: string | null) =>
      within((sql) =>
        sql.exec(
          "UPDATE agent_listing SET stopped_at = 5, stopped_top = ? WHERE account_id = ?",
          top,
          LEAD,
        ),
      );
    await stop(null);
    await money(HELPER, 4, 15, null, 0);
    expect(await read()).toEqual({
      left: null,
      noLimit: { agents: 1, more: false, who: [{ ...lead, stopped: true }] },
    });
    const helper = (column: "budget" | "stopped_at", to: number | null) =>
      within((sql) =>
        sql.exec(
          `UPDATE agent_listing SET ${column} = ? WHERE account_id = ?`,
          to,
          HELPER,
        ),
      );
    const free = async () => (await read()).noLimit.agents;
    // The helper has a budget of its own again, or is stopped as well: nothing goes on without a limit.
    await helper("budget", 40);
    expect(await free()).toBe(0);
    await helper("budget", null);
    await helper("stopped_at", 6);
    expect(await free()).toBe(0);
    // Stopped with everyone under it, nobody spends, until one of them is started again.
    await stop("mona/lead");
    expect(await free()).toBe(0);
    await helper("stopped_at", null);
    expect(await free()).toBe(1);
  });

  it("counts all an agent spent, though it's retired before the next step and tells the rest after", async () => {
    const now = Date.now();
    const issue = "mona/site#12";
    await spent(LEAD, 3, 1_000, [{ goal: "", microUsd: 1_000 }]);
    await spent(HELPER, 3, 5_000, [{ goal: issue, microUsd: 5_000 }]);
    await step(now);
    // It spends again, is retired while that waits for the step, and its session tells what it came to once it ends.
    await spent(HELPER, 4, 5_800, [{ goal: issue, microUsd: 800 }]);
    await deliver(HELPER, [
      { type: "account/retired", seq: 5, at: 5, accountId: HELPER, by: null },
    ]);
    const last = [
      { goal: issue, microUsd: 60 },
      { goal: '"Save my work"', microUsd: 5 },
    ];
    await spent(HELPER, 6, 5_865, last);
    // Told again, as a delivery whose answer was lost is: once is all it counts.
    await spent(HELPER, 6, 5_865, last);
    // One from an account that doesn't say what for yet has no amount to add.
    await spent(HELPER, 7, 5_865, undefined);
    await step(now);
    const read = async <T>(route: string): Promise<T> => {
      const res = await send(
        person(A.person),
        "GET",
        route + "?at=" + daysTo(now, 1).join(","),
      );
      expect(res.status).toBe(200);
      return res.json<T>();
    };
    const went = await read<Spent.Val>("/agents/spent");
    expect(went.team.microUsd).toBe(6_865);
    expect(went.agents.map((a) => [a.login, a.retired, a.microUsd])).toEqual([
      ["helper", true, 5_865],
      ["lead", false, 1_000],
    ]);
    expect(sums(went.goals)).toEqual([
      [issue, 5_860],
      ["", 1_000],
      ['"Save my work"', 5],
    ]);
    // The part of the team below its maker says so too, though it lists nobody any more, and the whole team does.
    const team = async (of: string, as: number = A.person) => {
      const res = await send(
        person(as),
        "GET",
        `/agents/listing?sort=tree&spent_since=${String(daysTo(now, 1)[0])}` +
          of,
      );
      return res.status === 200 ? res.json<Listing.Page>() : res.status;
    };
    expect(await team("&below=lead")).toMatchObject({
      agents: [],
      spent: { microUsd: 5_865, own: [] },
    });
    // Each listed one's own amount is a part of the total: the rest is the retired one's.
    expect(await team("")).toMatchObject({
      agents: [{ accountId: LEAD }],
      spent: { microUsd: 6_865, own: [1_000] },
    });
    expect(await team("", A.stranger)).toBe(404);
    // Its maker's own page says the number that list opens with, from the read of what it used.
    const used = async (since: number) =>
      send(
        { kind: "service", purpose: "usage", anonymous: true },
        "GET",
        `/usage/agents/${String(LEAD)}/time?over=budget&spent_since=${String(since)}`,
      );
    expect(await (await used(daysTo(now, 1)[0] ?? 0)).json()).toMatchObject({
      below: { microUsd: 5_865 },
    });
    expect((await used(now - 400 * DAY)).status).toBe(422);
    // Home's day, and its maker's with everyone below it, say the same.
    const home = await read<Listing.Spending>("/agents/spend");
    expect(home.days).toEqual([6_865]);
    expect(home.leads.map((l) => [l.accountId, l.days])).toEqual([
      [LEAD, [6_865]],
    ]);
    // Its maker retired too, the part of the team below it still says so: its page still leads there (githost#908).
    await deliver(LEAD, [
      { type: "account/retired", seq: 4, at: 6, accountId: LEAD, by: null },
    ]);
    const below = `&below=${String(LEAD)}`;
    expect(await team(below)).toMatchObject({
      agents: [],
      next: null,
      spent: { microUsd: 5_865, own: [] },
    });
    expect(await team(below, A.stranger)).toBe(404);
  });

  it("adds up a retired agent's spend within the rows a delivery says, as deep and on as much as may be", async () => {
    const now = Date.now();
    // Each made by the one before it, as deep as a chain goes: all of them are added to.
    const ids = Array.from(
      { length: CreatorPath.MAX_PATH_DEPTH },
      (_, i) => LEAD + 100 + i,
    );
    for (const [i, id] of ids.entries())
      await made(id, "deep-" + String(i), [
        ...ids.slice(0, i).toReversed(),
        A.person,
      ]);
    const last = ids.at(-1) ?? 0;
    const on = (from: number) =>
      Array.from({ length: Spent.MAX_TOLD }, (_, i) => ({
        goal: "mona/site#" + String(from + i),
        microUsd: 10,
      }));
    const total = 10 * Spent.MAX_TOLD;
    await spent(last, 3, total, on(1));
    await step(now);
    await spent(last, 4, 2 * total, on(100));
    const retired = await rowsOf(tenant(), () =>
      send(
        { kind: "service", purpose: "replication", anonymous: true },
        "POST",
        "/replication/deliver",
        {
          stream: { kind: "account", id: last },
          events: [
            {
              type: "account/retired",
              seq: 5,
              at: 5,
              accountId: last,
              by: null,
            },
          ],
        },
      ),
    );
    const late = await rowsOf(tenant(), () =>
      spent(last, 6, 3 * total, on(200)),
    );
    console.log("RETIRED ROWS", JSON.stringify({ retired, late }));
    const most = declared(TENANT_ROUTES, "POST", "/replication/deliver");
    for (const used of [retired, late]) {
      expect(used.read).toBeLessThanOrEqual(most.read);
      expect(used.written).toBeLessThanOrEqual(most.written);
    }
    const res = await send(
      person(A.person),
      "GET",
      "/agents/spent?at=" + daysTo(now, 1).join(","),
    );
    expect((await res.json<Spent.Val>()).team.microUsd).toBe(3 * total);
  });

  it("answers each agent's own spend and what for, and the team's, over the days asked", async () => {
    const now = Date.now();
    const issue = "mona/site#12";
    await spent(LEAD, 3, 1_000, [
      { goal: issue, microUsd: 700 },
      { goal: "", microUsd: 300 },
    ]);
    await spent(HELPER, 3, 5_000, [{ goal: issue, microUsd: 5_000 }]);
    await step(now - 2 * DAY);
    // Told twice before the next step, and once by an agent that doesn't say what for.
    await spent(LEAD, 4, 1_400, [{ goal: '"Tidy up"', microUsd: 400 }]);
    await spent(LEAD, 5, 1_500, [{ goal: '"Tidy up"', microUsd: 100 }]);
    await spent(HELPER, 4, 5_050, undefined);
    await step(now);
    const read = async (days: number): Promise<Spent.Val> => {
      const res = await send(
        person(A.person),
        "GET",
        "/agents/spent?at=" + daysTo(now, days).join(","),
      );
      expect(res.status).toBe(200);
      return res.json<Spent.Val>();
    };
    const week = await read(7);
    expect(week.team).toEqual({
      microUsd: 6_550,
      days: [0, 0, 0, 0, 6_000, 0, 550],
    });
    expect(week.agents.map((a) => [a.login, a.microUsd, sums(a.on)])).toEqual([
      [
        "helper",
        5_050,
        [
          [issue, 5_000],
          [Spent.UNNAMED, 50],
        ],
      ],
      [
        "lead",
        1_500,
        [
          [issue, 700],
          ['"Tidy up"', 500],
          ["", 300],
        ],
      ],
    ]);
    expect(week.agentsCount).toBe(2);
    // What the one it made spent is beside the lead's own, and in nobody's twice.
    expect(week.agents.map((a) => a.below)).toEqual([0, 5_050]);
    expect(sums(week.goals)).toEqual([
      [issue, 5_700],
      ['"Tidy up"', 500],
      ["", 300],
      [Spent.UNNAMED, 50],
    ]);
    // The lists of one of the days alone, beside all of the team's.
    const third = await send(
      person(A.person),
      "GET",
      "/agents/spent?of=4&at=" + daysTo(now, 7).join(","),
    );
    const one = await third.json<Spent.Val>();
    expect(one.team).toEqual(week.team);
    expect(one.agents.map((a) => [a.login, a.microUsd, a.below])).toEqual([
      ["helper", 5_000, 0],
      ["lead", 1_000, 5_000],
    ]);
    expect(sums(one.goals)).toEqual([
      [issue, 5_700],
      ["", 300],
    ]);
    const none = await send(
      person(A.person),
      "GET",
      "/agents/spent?of=7&at=" + daysTo(now, 7).join(","),
    );
    expect(none.status).toBe(422);
    const today = await read(1);
    expect(today.team.microUsd).toBe(550);
    expect(today.agents.map((a) => [a.login, a.microUsd])).toEqual([
      ["lead", 500],
      ["helper", 50],
    ]);
    expect(today.agents.map((a) => a.below)).toEqual([50, 0]);
    // When each last spent, on whichever day one asks for.
    expect(today.agents.map((a) => a.lastAt)).toEqual([now, now]);
    expect(one.agents.map((a) => a.lastAt)).toEqual([now, now]);
    // Nothing here says that either is at work, so neither is spending now.
    expect(today.agents.map((a) => a.now)).toEqual([false, false]);
    // Home's days are the same sums.
    const home = await send(
      person(A.person),
      "GET",
      "/agents/spend?at=" + daysTo(now, 7).join(","),
    );
    expect(await home.json()).toMatchObject({ days: week.team.days });
    // Nobody else's, and only days it keeps.
    expect(
      (
        await send(
          person(A.person + 1),
          "GET",
          "/agents/spent?at=" + daysTo(now, 7).join(","),
        )
      ).status,
    ).toBe(404);
    const old = [now - 40 * DAY, now].map((t) => t - (t % QUARTER));
    expect(
      (await send(person(A.person), "GET", "/agents/spent?at=" + old.join(",")))
        .status,
    ).toBe(422);
  });

  it("says who is spending now: heard of in the last minutes, and in a turn that nothing has stopped", async () => {
    const run = (
      id: number,
      seq: number,
      state: Listing.RunState,
      resting: number | null = null,
    ) =>
      deliver(id, [
        {
          type: "account/run",
          seq,
          at: seq,
          accountId: id,
          state,
          since: seq,
          session: state === "none" ? null : "s1",
          resting,
          cause: null,
          last: null,
          asks: null,
          asksAt: null,
          asksOn: null,
          asksRepo: null,
          asksThing: null,
          asksMachine: null,
          asksMachineName: null,
          answered: null,
          answeredAt: null,
          waits: true,
          goal: null,
          stopped: null,
          offline: null,
        },
      ]);
    const read = async () => {
      const res = await send(
        person(A.person),
        "GET",
        "/agents/spent?at=" + daysTo(Date.now(), 2).join(","),
      );
      const s = await res.json<Spent.Val>();
      return {
        ...s.spendingNow,
        who: s.spendingNow.who.map((a) => a.login),
        rows: s.agents.filter((a) => a.now).map((a) => a.login),
      };
    };
    const now = Date.now();
    await run(LEAD, 3, "running");
    await run(HELPER, 3, "running");
    // At work the whole time, and waiting for something this last hour.
    await spent(LEAD, 4, 1_000, [{ goal: "", microUsd: 1_000 }]);
    await step(now - 3_600_000);
    await spent(HELPER, 4, 5_000, [{ goal: "", microUsd: 5_000 }]);
    await step(now);
    expect(await read()).toEqual({
      agents: 1,
      more: false,
      who: ["helper"],
      rows: ["helper"],
    });
    // What it spends counts for its maker's row too, which hasn't spent anything itself.
    await run(HELPER, 5, "running", now);
    expect(await read()).toEqual({
      agents: 0,
      more: false,
      who: [],
      rows: [],
    });
    await run(HELPER, 6, "running");
    expect(await read()).toMatchObject({ who: ["helper"] });
    await run(HELPER, 7, "none");
    expect(await read()).toMatchObject({ agents: 0, who: [] });
  });

  it("lets go of what's past the days it keeps", async () => {
    const now = Date.now();
    await spent(LEAD, 3, 1_000, [{ goal: "", microUsd: 1_000 }]);
    await step(now - 33 * DAY);
    await spent(HELPER, 3, 7, [{ goal: "", microUsd: 7 }]);
    await step(now);
    const rows = await within((sql) =>
      sql
        .exec<{ id: number; kept: number }>(
          "SELECT account_id AS id, kept FROM agent_spent UNION ALL SELECT account_id, kept FROM agent_spent_on ORDER BY id",
        )
        .toArray(),
    );
    expect(rows).toEqual([
      { id: 0, kept: 7 },
      { id: 0, kept: 7 },
      // Nothing of its own in the days kept: its row is for what the one it made spent.
      { id: LEAD, kept: 0 },
      { id: HELPER, kept: 7 },
      { id: HELPER, kept: 7 },
    ]);
  });

  it("starts from the nine days kept before it: each agent's own, less those it made", async () => {
    const now = Date.now();
    await spent(LEAD, 3, 1_000, []);
    await spent(HELPER, 3, 5_000, []);
    await step(now - 2 * DAY);
    await spent(LEAD, 4, 1_200, []);
    // One that spends nothing itself, with one below it that does.
    await made(LEAD + 10, "chief", [A.person]);
    await made(LEAD + 11, "clerk", [LEAD + 10, A.person]);
    await spent(LEAD + 11, 3, 70, []);
    await step(now);
    const [kept, filled] = await within((sql) => {
      const rows = () => ({
        spent: sql
          .exec("SELECT * FROM agent_spent ORDER BY account_id")
          .toArray(),
        on: sql
          .exec("SELECT * FROM agent_spent_on ORDER BY account_id")
          .toArray(),
      });
      const before = rows();
      sql.exec(
        "DROP TABLE agent_spent; DROP TABLE agent_spent_on; ALTER TABLE agent_listing DROP COLUMN spend_pending_on; " +
          "ALTER TABLE agent_spend_total DROP COLUMN spent_since",
      );
      // Counting began long before the nine days that are left to fill from.
      sql.exec("UPDATE agent_spend_total SET since = ?", now - 20 * DAY);
      sql.exec(tables);
      sql.exec(below);
      sql.exec(last);
      return [before, rows()];
    });
    expect(kept.spent).toHaveLength(5);
    const res = await send(
      person(A.person),
      "GET",
      "/agents/spent?at=" + daysTo(now, 30).join(","),
    );
    expect((await res.json<Spent.Val>()).since).toBe(
      (Math.floor(now / DAY) - 8) * DAY,
    );
    // The days say what was spent, not the minute it was last heard of.
    expect(filled).toEqual({
      ...kept,
      spent: kept.spent.map((r) => ({ ...r, last_at: null })),
    });
  });

  it("reads and steps within the rows it says, with more agents and goals than it answers", async () => {
    const now = Date.now();
    const goals = 20;
    await within((sql) => {
      // More stopped leads than are looked at, each with an agent under it that goes on.
      const put = (id: number, path: string, stopped: number | null) =>
        sql.exec(
          "INSERT INTO agent_listing (account_id, login, name, path, changed_at, created, stopped_at) VALUES (?, ?, '', ?, 0, 1, ?)",
          id,
          "s" + String(id),
          path,
          stopped,
        );
      for (let i = 0; i < 60; i++) {
        const path = CreatorPath.creatorPath(
          A.person,
          [],
          9_000 + i,
          () => true,
        );
        put(9_000 + i, path, 5);
        put(9_100 + i, path + CreatorPath.segment(9_100 + i), null);
      }
      for (let g = 0; g < goals; g++)
        for (const at of [now - DAY, now])
          SpentOps.heard(
            sql,
            Array.from({ length: 160 }, (_, i) => ({
              accountId: LEAD + i,
              microUsd: 1_000 + i,
              on: Array.from({ length: 5 }, (_g, k) => ({
                goal: "mona/site#" + String(g * 5 + k + (at === now ? 0 : 500)),
                microUsd: 100 + k,
              })),
            })),
            new Map(),
            at,
          );
    });
    const used = await rowsOf(tenant(), async () => {
      const res = await send(
        person(A.person),
        "GET",
        "/agents/spent?at=" + daysTo(now, 30).join(","),
      );
      // More of them than it looks at: it doesn't say how many.
      expect(await res.json()).toMatchObject({ agentsCount: null });
    });
    const most = declared(TENANT_ROUTES, "GET", "/agents/spent");
    expect(most.read).toBe(SpentOps.READ_ROWS);
    expect(used.read).toBeGreaterThan(400);
    expect(used.read).toBeLessThanOrEqual(most.read);
    expect(used.written).toBe(0);
    // A step's part of it: every agent on goals of its own.
    const n = 100;
    const wrote = await runInDurableObject(
      tenant(),
      (_i: TenantDomain, s: DurableObjectState) =>
        rowsIn(s.storage.sql, async () => {
          SpentOps.heard(
            s.storage.sql,
            Array.from({ length: n }, (_, i) => ({
              accountId: LEAD + i,
              microUsd: 10_000,
              on: Array.from({ length: 5 }, (_g, k) => ({
                goal: "mona/other#" + String(i * 5 + k),
                microUsd: 1_000,
              })),
            })),
            // Each under seven of its own.
            new Map(Array.from({ length: 7 * n }, (_, i) => [LEAD + n + i, 1])),
            now + QUARTER,
          );
          SpentOps.prune(s.storage.sql, now + 40 * DAY);
        }),
    );
    console.log("SPENT ROWS", JSON.stringify({ used, wrote }));
    expect(wrote.read).toBeLessThanOrEqual(SpentOps.stepRows(n).read);
    expect(wrote.written).toBeLessThanOrEqual(SpentOps.stepRows(n).written);
  });

  it("adds a telling to what waits, and names no more than there is", () => {
    const a = { goal: "mona/site#1", microUsd: 5 };
    const b = { goal: "", microUsd: 3 };
    expect(Spent.shared([a], [b, a], 13)).toEqual([{ ...a, microUsd: 10 }, b]);
    // Some of it was counted before: the most first, as far as it goes.
    expect(Spent.shared([], [a, b], 6)).toEqual([a, { ...b, microUsd: 1 }]);
    expect(Spent.shared([], [a], 9)).toEqual([
      a,
      { goal: Spent.UNNAMED, microUsd: 4 },
    ]);
  });
});

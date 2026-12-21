// An agent handed from one maker to the next, each funding it out of its own budget (an agent funds only
// the agents it made, githost#530): each funder's part is kept apart, a person's lowering takes from the
// end of the order spend draws on, and a retire sends what's left to its maker then. No dollar is counted twice or lost.
import { reads } from "@githost/directory/d1";
import {
  env,
  runDurableObjectAlarm,
  runInDurableObject,
} from "cloudflare:test";
import { beforeEach, describe, expect, it } from "vitest";
import * as Account from "../../src/account/account.ts";
import { AccountDomain } from "../../src/account/account-domain.ts";
import type * as Agents from "../../src/agents/agents.ts";
import * as AccountSql from "../../src/account/account-sql.ts";
import * as BudgetMoneyOps from "../../src/budget/budget-money-ops.ts";
import * as Money from "./money.ts";
import type * as Budget from "../../src/budget/budget.ts";
import { ACCOUNT_ROUTES } from "../../src/routes.ts";
import { AGENTS_FIXTURES } from "../fixtures/agents.ts";
import { ACCOUNTS } from "../fixtures/fixture.ts";
import {
  construct,
  makeWorld,
  principalSeal,
  serviceSeal,
  setMembers,
} from "./replay.ts";

const FUNDER: Agents.Grant = {
  scopes: { contents: "write" },
  // An organization's agent names only its organization's repositories as it's made (githost#648), and these
  // tests' are a person's: no list, since its roles decide where it works (githost#609).
  repos: "all",
  refs: null,
  paths: null,
  expiresAt: null,
  makesRepos: false,
};
const PLAIN: Agents.Grant = { ...FUNDER, scopes: { contents: "write" } };

interface Answer {
  readonly status: number;
  readonly body: unknown;
}

interface Agent {
  readonly id: number;
  readonly token: string;
  readonly seal: string;
}

const stub = (id: number) =>
  env.AccountDomain.getByName(Account.objectName({ accountId: id }));

function field(value: unknown, ...path: string[]): unknown {
  let at: unknown = value;
  for (const key of path) at = Reflect.get(Object(at), key);
  return at;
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

const person = async (): Promise<string> =>
  await principalSeal("person", "session");

/** The organization's person makes an agent of it, with a budget of `dollars`. */
async function ofOrg(
  name: string,
  grant: Agents.Grant,
  dollars: number,
): Promise<Agent> {
  const made = await send(ACCOUNTS.org, await person(), "POST", "/agents", {
    name,
    displayName: null,
    budget: dollars * 1e6,
    grant,
  });
  expect([made.status, field(made.body, "message")]).toEqual([201, undefined]);
  const id = field(made.body, "agent", "accountId");
  const token = field(made.body, "token", "token");
  if (typeof id !== "number" || typeof token !== "string")
    throw new Error("no agent");
  const verified = await send(id, token, "POST", "/verify", {
    aud: ["auth"],
    rid: "t",
    meter: null,
  });
  const seal = field(verified.body, "seal");
  if (typeof seal !== "string") throw new Error("not verified");
  return { id, token, seal };
}

async function inAgent<T>(
  id: number,
  f: (context: Account.Context) => T,
): Promise<T> {
  return await runInDurableObject(stub(id), (instance) => {
    if (!(instance instanceof AccountDomain)) throw new Error("not an Account");
    const context = instance.initContext(
      reads(env.directory),
      reads(env.signin),
    );
    if (context === undefined) throw new Error("not constructed");
    return f(context);
  });
}

const stateOf = async (id: number): Promise<Budget.State> =>
  await inAgent(id, (context) => Money.stateOf(context));

const spend = async (id: number, dollars: number): Promise<void> =>
  await inAgent(id, (context) => {
    Money.spent(context, dollars * 1e6);
  });

/** `funder` hands `target` `dollars` out of its own budget. */
/**
 * `target` is `maker`'s now, as a reassign leaves it: an agent funds only the agents it made
 * (githost#530), so a target with several funders has been handed from one to the next.
 */
const handedTo = (target: Agent, maker: Agent): Promise<void> =>
  inAgent(target.id, (context) => {
    context.sql.exec(
      "UPDATE AgentTree SET creatorId = ?, chain = ? WHERE accountId = ?",
      maker.id,
      JSON.stringify([maker.id, ACCOUNTS.person]),
      target.id,
    );
  });

/** `funder` funds `target`, once it has been handed it. */
const fund = async (
  funder: Agent,
  target: Agent,
  dollars: number,
): Promise<Answer> => {
  await handedTo(target, funder);
  return await send(
    funder.id,
    funder.seal,
    "PUT",
    "/budget/children/" + String(target.id),
    { amount: dollars * 1e6 },
  );
};

const set = async (
  target: Agent,
  seal: string,
  dollars: number,
  was: number,
): Promise<Answer> =>
  await send(target.id, seal, "PUT", "/budget", {
    budget: dollars * 1e6,
    was: was * 1e6,
  });

/** Run what `id` queued to send money back until none is left. */
async function sendsBack(id: number): Promise<void> {
  await send(id, await person(), "GET", "/budget");
  for (let i = 0; i < 12; i++) {
    const left = await runInDurableObject(
      stub(id),
      (_instance, state) =>
        state.storage.sql
          .exec(
            "UPDATE actor_queue SET scheduled = 0 WHERE type = 'budget/land' RETURNING messageId",
          )
          .toArray().length,
    );
    if (left === 0) return;
    await runDurableObjectAlarm(stub(id));
  }
  throw new Error("it never settles");
}

/** The rows `id`'s Account reads and writes from now on. */
async function countRows(
  id: number,
): Promise<() => { readonly read: number; readonly written: number }> {
  const cursors: { readonly rowsRead: number; readonly rowsWritten: number }[] =
    [];
  await inAgent(id, ({ sql }) => {
    const exec = sql.exec.bind(sql);
    Object.defineProperty(sql, "exec", {
      configurable: true,
      value: (query: string, ...bindings: unknown[]) => {
        const cursor = exec(query, ...bindings);
        cursors.push(cursor);
        return cursor;
      },
    });
  });
  return () => ({
    read: cursors.reduce((n, c) => n + c.rowsRead, 0),
    written: cursors.reduce((n, c) => n + c.rowsWritten, 0),
  });
}

/** A funder's money: what it has, as dollars, and that it adds up to what it was given. */
async function money(agent: Agent): Promise<{
  readonly spent: number;
  readonly allotted: number;
  readonly headroom: number;
}> {
  const s = await stateOf(agent.id);
  return {
    spent: s.spent / 1e6,
    allotted: s.allotted / 1e6,
    headroom: ((s.budget ?? 0) - s.spent - s.allotted) / 1e6,
  };
}

beforeEach(async () => {
  await makeWorld(AGENTS_FIXTURES.create);
  expect((await construct("org")).status).toBe(201);
  await setMembers("org", ["person"], ["person"]);
});

describe("funding by an organization's agents", () => {
  it("keeps each funder's part, handed from one maker to the next, and closes each as it retires", async () => {
    const target = await ofOrg("target", PLAIN, 2);
    const funders = [
      await ofOrg("f1", FUNDER, 10),
      await ofOrg("f2", FUNDER, 10),
      await ofOrg("f3", FUNDER, 10),
    ];
    for (const f of funders)
      expect((await fund(f, target, 1)).status, String(f.id)).toBe(200);
    expect(await stateOf(target.id)).toMatchObject({ budget: 5e6 });
    for (const f of funders)
      expect(await money(f)).toEqual({ spent: 0, allotted: 1, headroom: 9 });
    await spend(target.id, 2.5);

    // Its maker sets it as a whole: it may take agents' parts, never what people gave, and never
    // raises it past what's there (that's funding, out of its own budget).
    expect((await set(target, funders[2]!.seal, 6, 5)).status).toBe(422);

    // Retired, what it has left goes back to its maker now, f3: what f1 and f2 gave is gone.
    // As tree-ops retire does, in its transaction.
    await inAgent(target.id, (context) =>
      context.storage.transactionSync(() => {
        BudgetMoneyOps.close(context, ACCOUNTS.person, Date.now());
        AccountSql.update(context.sql, {
          accountId: target.id,
          retiredAt: Date.now(),
        });
      }),
    );
    await sendsBack(target.id);
    for (const f of [funders[0]!, funders[1]!])
      expect(await money(f)).toEqual({ spent: 1, allotted: 0, headroom: 9 });
    expect(await money(funders[2]!)).toEqual({
      spent: 0,
      allotted: 0,
      headroom: 11.5,
    });
    // Retired again, as a retried request would be: nothing moves twice.
    await inAgent(target.id, (context) =>
      context.storage.transactionSync(() => {
        BudgetMoneyOps.close(context, ACCOUNTS.person, Date.now());
      }),
    );
    await sendsBack(target.id);
    expect((await money(funders[0]!)).headroom).toBe(9);
    expect((await money(funders[2]!)).headroom).toBe(11.5);
  });

  it("a person's lowering takes what people gave, then the funders' parts, newest first", async () => {
    const target = await ofOrg("target", PLAIN, 1);
    const f1 = await ofOrg("f1", FUNDER, 10);
    const f2 = await ofOrg("f2", FUNDER, 10);
    expect((await fund(f1, target, 1)).status).toBe(200);
    expect((await fund(f2, target, 1)).status).toBe(200);
    // The person adds $1: $4 in all.
    expect((await set(target, await person(), 4, 3)).status).toBe(200);
    // Lowered by $2.50: the $2 people gave, then $0.50 of f2's, the newer of the agents'.
    const lowered = await set(target, await person(), 1.5, 4);
    expect(field(lowered.body, "state", "budget")).toBe(1.5e6);
    await sendsBack(target.id);
    expect(await money(f2)).toEqual({
      spent: 0,
      allotted: 0.5,
      headroom: 9.5,
    });
    expect(await money(f1)).toEqual({ spent: 0, allotted: 1, headroom: 9 });
  });

  it("taken away by a person, sends each of three funders its part, within the route's declared rows", async () => {
    const target = await ofOrg("target", PLAIN, 2);
    const funders = [
      await ofOrg("f1", FUNDER, 10),
      await ofOrg("f2", FUNDER, 10),
      await ofOrg("f3", FUNDER, 10),
    ];
    for (const f of funders)
      expect((await fund(f, target, 1)).status).toBe(200);
    // A funder takes back its own part, never the whole.
    const refused = await send(target.id, funders[0]!.seal, "PUT", "/budget", {
      budget: null,
      was: 5e6,
    });
    expect(refused.status).toBe(403);
    await spend(target.id, 2.5);
    const seal = await person();
    const rows = await countRows(target.id);
    const gone = await send(target.id, seal, "PUT", "/budget", {
      budget: null,
      was: 5e6,
    });
    const { read, written } = rows();
    console.log(
      "PUT /budget, taken away from three: " + read + "R " + written + "W",
    );
    expect(gone.body).toMatchObject({ set: true, state: { budget: null } });
    const declared = ACCOUNT_ROUTES.find(
      (r) => r.method === "PUT" && r.path === "/budget",
    )?.rows;
    expect(read).toBeLessThanOrEqual(declared?.read ?? 0);
    expect(written).toBeLessThanOrEqual(declared?.written ?? 0);
    await sendsBack(target.id);
    // $2.50 is left: the $2 people gave is at its end, and $0.50 is the newest funder's.
    expect(await Promise.all(funders.map(money))).toEqual([
      { spent: 1, allotted: 0, headroom: 9 },
      { spent: 1, allotted: 0, headroom: 9 },
      { spent: 0.5, allotted: 0, headroom: 9.5 },
    ]);
  });

  it("refuses an agent that didn't make it, and takes none of its money", async () => {
    const target = await ofOrg("target", PLAIN, 1);
    const plain = await ofOrg("plain", PLAIN, 10);
    const refused = await send(
      plain.id,
      plain.seal,
      "PUT",
      "/budget/children/" + String(target.id),
      { amount: 1e6 },
    );
    expect(refused.status).toBe(403);
    expect(await money(plain)).toEqual({ spent: 0, allotted: 0, headroom: 10 });
    expect(await stateOf(target.id)).toMatchObject({ budget: 1e6 });
    // Nor does it lower one it didn't fund.
    expect((await set(target, plain.seal, 0, 1)).status).toBe(403);
  });
});

describe("the audit log's record of an agent's money (githost#732)", () => {
  /** The `funds` entries at `id`, oldest first: who did it, through what, why, and its budget before and after. */
  const funds = async (id: number): Promise<unknown[]> =>
    await inAgent(id, ({ sql }) =>
      sql
        .exec<{ entry: string }>(
          "SELECT entry FROM audit_log WHERE origin IS NULL AND json_extract(entry, '$.what') = 'funds' ORDER BY seq",
        )
        .toArray()
        .map((r) => {
          const e: unknown = JSON.parse(r.entry);
          return {
            by: field(e, "by", "id"),
            through: field(e, "through", "kind") ?? null,
            why: field(e, "from", "why") ?? null,
            on: field(e, "on", "id"),
            before: field(e, "before"),
            after: field(e, "after", "allotted"),
          };
        }),
    );

  it("a person's funding, setting and lowering each write one, as them, with the budget before and after", async () => {
    const agent = await ofOrg("kept", PLAIN, 10);
    const made = await funds(agent.id);
    const seal = await person();
    const funded = await send(agent.id, seal, "POST", "/budget/fund", {
      amount: 5e6,
      key: "k1",
    });
    expect(funded.status, JSON.stringify(funded.body)).toBe(200);
    // The same funding again moves nothing, and writes nothing.
    await send(agent.id, seal, "POST", "/budget/fund", {
      amount: 5e6,
      key: "k1",
    });
    expect((await set(agent, seal, 8, 15)).status).toBe(200);
    const after = (await funds(agent.id)).slice(made.length);
    expect(after).toEqual([
      {
        by: ACCOUNTS.person,
        through: "signed-in",
        why: null,
        on: agent.id,
        before: { allotted: 10e6 },
        after: 15e6,
      },
      {
        by: ACCOUNTS.person,
        through: "signed-in",
        why: null,
        on: agent.id,
        before: { allotted: 15e6 },
        after: 8e6,
      },
    ]);
  });

  it("names the person when the web funds on their seal, as Notifications' ask does", async () => {
    const agent = await ofOrg("asked", PLAIN, 10);
    const made = (await funds(agent.id)).length;
    const web = await serviceSeal("web", "budget", { on: await person() });
    const funded = await send(agent.id, web, "POST", "/budget/fund", {
      amount: 2e6,
    });
    expect(funded.status, JSON.stringify(funded.body)).toBe(200);
    expect((await funds(agent.id)).slice(made)).toEqual([
      {
        by: ACCOUNTS.person,
        through: "signed-in",
        why: null,
        on: agent.id,
        before: { allotted: 10e6 },
        after: 12e6,
      },
    ]);
  });

  it("an agent handing on its budget writes one at the agent it funds, by it, and none for its own share", async () => {
    const funder = await ofOrg("funder", FUNDER, 10);
    const target = await ofOrg("target", PLAIN, 1);
    const before = (await funds(target.id)).length;
    const own = (await funds(funder.id)).length;
    expect((await fund(funder, target, 2)).status).toBe(200);
    expect((await funds(target.id)).slice(before)).toEqual([
      {
        by: funder.id,
        // The funder's own credential, carried with the money to the act its entry joins.
        through: "token",
        why: "budget-moved",
        on: target.id,
        before: { allotted: 1e6 },
        after: 3e6,
      },
    ]);
    expect(await funds(funder.id)).toHaveLength(own);
  });
});

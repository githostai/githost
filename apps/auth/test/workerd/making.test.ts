// POST /tree/making in workerd: what an agent's own Account decides when it makes another agent
// (tree-ops startMaking): what it may start agents on, the chain's depth and its budget, judged and settled together.
import { reads } from "@githost/directory/d1";
import {
  env,
  runDurableObjectAlarm,
  runInDurableObject,
} from "cloudflare:test";
import { describe, expect, it } from "vitest";
import * as Account from "../../src/account/account.ts";
import { AccountDomain } from "../../src/account/account-domain.ts";
import * as AgentsSql from "../../src/agents/agents-sql.ts";
import type * as Agents from "../../src/agents/agents.ts";
import * as Ledger from "../../src/budget/ledger.ts";
import * as LedgerSql from "../../src/budget/ledger-sql.ts";
import * as TreeSql from "../../src/tree/tree-sql.ts";
import { AGENTS_FIXTURES } from "../fixtures/agents.ts";
import { ACCOUNTS } from "../fixtures/fixture.ts";
import { makeWorld, principalSeal, serviceSeal } from "./replay.ts";

const CHILD = ACCOUNTS.agent + 100;

/** What the maker may start agents on, and less. */
const OWN: Agents.Limits = {
  models: ["claude-sonnet-5-5", "claude-haiku-5-5"],
  effort: "high",
};
const NARROWER: Agents.Limits = { models: ["claude-haiku-5-5"], effort: "low" };
const ANY: Agents.Limits = { models: null, effort: null };

const stub = () =>
  env.AccountDomain.getByName(
    Account.objectName({ accountId: ACCOUNTS.agent }),
  );

function inMaker<R>(run: (context: Account.Context) => R): Promise<R> {
  return runInDurableObject(stub(), (instance) => {
    if (!(instance instanceof AccountDomain)) throw new Error("not an Account");
    const context = instance.initContext(
      reads(env.directory),
      reads(env.signin),
    );
    if (context === undefined) throw new Error("not constructed");
    return run(context);
  });
}

/** The maker (the fixtures' agent), which may start agents on `limits`, with a budget of `budget` when one is given. */
async function maker(
  limits: Agents.Limits,
  budget: number | null = null,
): Promise<void> {
  await makeWorld(AGENTS_FIXTURES.retire);
  await inMaker((context) => {
    AgentsSql.setStarts(context.sql, ACCOUNTS.agent, {
      mayStart: true,
      ...limits,
    });
  });
  if (budget === null) return;
  const funded = await send(
    await principalSeal("person", "session"),
    "POST",
    "/budget/fund",
    { amount: budget },
  );
  expect(funded.status).toBe(200);
}

async function send(
  seal: string,
  method: string,
  path: string,
  body: unknown,
): Promise<{ status: number; body: unknown }> {
  const response = await stub().fetch("https://auth" + path, {
    method,
    headers: {
      Authorization: "Bearer " + seal,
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

const asMaker = () => serviceSeal("auth", "tree", { for: ACCOUNTS.agent });

const making = async (
  limits: Agents.Limits,
  budget: number | null = null,
  childId = CHILD,
) =>
  await send(await asMaker(), "POST", "/tree/making", {
    childId,
    ...limits,
    budget,
    tokenId: null,
  });

const message = (answer: { body: unknown }): unknown =>
  Reflect.get(Object(answer.body), "message");

const state = () =>
  inMaker((context) => ({
    allotted: Ledger.stateOf(LedgerSql.booksOf(context)).allotted,
    kinds: Ledger.linesOf(LedgerSql.booksOf(context))
      .toReversed()
      .map((e) => e.kind),
    children: TreeSql.pageChildren(context.sql, 0, 10),
  }));

describe("POST /tree/making", () => {
  it("records the child and answers its chain, the maker first, and what it may start agents on", async () => {
    await maker(OWN);
    expect(await making(NARROWER)).toEqual({
      status: 200,
      body: {
        chain: [ACCOUNTS.agent, ACCOUNTS.person],
        budgetId: ACCOUNTS.agent,
        origin: null,
        tokenEndsAt: null,
        ...NARROWER,
      },
    });
    expect(await state()).toEqual({
      allotted: 0,
      kinds: [],
      children: [CHILD],
    });
  });

  it("gives the child its maker's own models and effort where none is asked", async () => {
    for (const own of [OWN, ANY]) {
      await maker(own);
      expect(await making(ANY)).toMatchObject({ status: 200, body: own });
    }
  });

  it("refuses a model or effort beyond its maker's, naming it, and records nothing", async () => {
    await maker(OWN);
    for (const [change, excess] of [
      [{ models: ["claude-opus-5-5"] }, "model: claude-opus-5-5"],
      [{ effort: "max" }, "effort: max"],
    ] as const) {
      const answer = await making({ ...NARROWER, ...change });
      expect([answer.status, Reflect.get(Object(answer.body), "type")]).toEqual(
        [403, "forbidden"],
      );
      expect(String(message(answer))).toContain(excess);
    }
    expect((await state()).children).toEqual([]);
    // A maker with no limits bounds nothing.
    await maker(ANY);
    expect((await making({ ...OWN, effort: "max" })).status).toBe(200);
  });

  it("refuses a maker that may not start agents", async () => {
    await maker(OWN);
    await inMaker((context) => {
      AgentsSql.setStarts(context.sql, ACCOUNTS.agent, {
        mayStart: false,
        ...OWN,
      });
    });
    expect((await making(NARROWER)).status).toBe(403);
    expect((await state()).children).toEqual([]);
  });

  it("makes an eighth level and refuses a ninth", async () => {
    await maker(OWN);
    const deep = async (above: number) => {
      const chain = Array.from({ length: above }, (_, i) => 9000 + i);
      await inMaker((context) => {
        context.sql.exec(
          "UPDATE AgentTree SET chain = ? WHERE accountId = ?",
          JSON.stringify(chain),
          ACCOUNTS.agent,
        );
      });
    };
    await deep(7);
    expect((await making(NARROWER)).status).toBe(200);
    await deep(8);
    const ninth = await making(NARROWER, null, CHILD + 1);
    expect([ninth.status, message(ninth)]).toEqual([
      422,
      "an agent's chain is at most 8 deep (this one would be 9)",
    ]);
  });

  it("refuses a revoked maker and a retired one", async () => {
    for (const column of ["revokedAt", "retiredAt"]) {
      await maker(OWN);
      await runInDurableObject(stub(), (_instance, storage) => {
        storage.storage.sql.exec(
          "UPDATE Account SET " + column + " = 1 WHERE accountId = ?",
          ACCOUNTS.agent,
        );
      });
      expect((await making(NARROWER)).status, column).toBe(403);
    }
  });

  it("refuses a stopped maker", async () => {
    await maker(OWN);
    const stop = await send(
      await principalSeal("person", "session"),
      "PUT",
      "/stop",
      { why: null },
    );
    expect(stop.status).toBe(200);
    const refused = await making(NARROWER);
    expect(refused.status).toBe(403);
    expect(message(refused)).toBe("A stopped agent makes no agents");
  });

  it("gives a budget out of what its maker's has left, and never more; one with none spends from its maker's", async () => {
    await maker(OWN, 5_000_000);
    expect((await making(NARROWER, null, CHILD + 2)).status).toBe(200);
    // Two at once can't spend the same dollar: one is made, the other told what's left.
    const both = await Promise.all([
      making(NARROWER, 3_000_000),
      making(NARROWER, 3_000_000, CHILD + 1),
    ]);
    expect(both.map((r) => r.status).sort((a, b) => a - b)).toEqual([200, 422]);
    const [short] = both.filter((r) => r.status === 422);
    expect(message({ body: short?.body })).toBe(
      "budget: at most $2.00 now: it comes out of the budget mona/scout spends from, which has no more left",
    );
    // Which refusal it is, for a program to act on: more budget, or less asked.
    expect(Reflect.get(Object(short?.body), "code")).toBe("budget_limit");
    expect(await state()).toMatchObject({
      allotted: 3_000_000,
      kinds: ["allot", "set"],
    });
  });

  it("allots once however often it's asked, refuses another amount, and gives it back once", async () => {
    await maker(OWN, 5_000_000);
    for (let i = 0; i < 2; i++)
      expect((await making(NARROWER, 2_000_000)).status).toBe(200);
    expect((await making(NARROWER, 1_000_000)).status).toBe(422);
    expect((await state()).allotted).toBe(2_000_000);
    const cancel = async () =>
      (
        await send(
          await asMaker(),
          "DELETE",
          "/tree/making/" + String(CHILD),
          null,
        )
      ).status;
    expect([await cancel(), await cancel()]).toEqual([204, 404]);
    await runDurableObjectAlarm(stub());
    expect(await state()).toEqual({
      allotted: 0,
      kinds: ["returned", "allot", "set"],
      children: [],
    });
  });

  it("refuses a making that doesn't say which token it's on, and records nothing", async () => {
    await maker(OWN);
    const answer = await send(await asMaker(), "POST", "/tree/making", {
      childId: CHILD,
      ...NARROWER,
      budget: null,
    });
    expect(answer.status).toBe(422);
    expect((await state()).children).toEqual([]);
  });

  it("is auth's alone, acting for the maker", async () => {
    await maker(OWN);
    const body = {
      childId: CHILD,
      ...NARROWER,
      budget: null,
      tokenId: null,
    };
    for (const seal of [
      await principalSeal("agent", "session"),
      await serviceSeal("api", "tree", { for: ACCOUNTS.agent }),
      await serviceSeal("auth", "tree", { for: ACCOUNTS.person }),
    ]) {
      const answer = await send(seal, "POST", "/tree/making", body);
      expect([401, 403]).toContain(answer.status);
    }
    expect((await state()).children).toEqual([]);
  });
});

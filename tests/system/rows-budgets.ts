// Budgets in the rows world (rows-world.ts): what a call to Claude costs to count, from an agent's own
// budget and from the one above it, and what moving money costs (docs/contributing/agents.md#budgets-and-spend). The calls are told as
// the engine tells them, signed with the serve's own key.
import { keysIn } from "../../config/keys.ts";
import {
  importSigningKey,
  signClaims,
} from "../../packages/lib/src/claims-sign.ts";
import { field } from "./rows.ts";
import type { Action, Agent } from "./rows-world.ts";

interface Access {
  readonly base: string;
  /** The serve's keys.json. */
  readonly keys: string;
  /** The person, one of their repositories (`owner/name`), and their runner's id. */
  readonly me: Agent;
  readonly repo: string;
  readonly runner: string;
  readonly rest: (
    method: string,
    path: string,
    bearer: string,
    body?: unknown,
  ) => Promise<unknown>;
  readonly tool: (who: Agent, name: string, args: unknown) => Promise<unknown>;
  /** Take the next start as the runner and say it's running: its session. */
  readonly takenUp: (name: string) => Promise<string>;
  /** The agent `name` in its running session, its token always the newest taken. */
  readonly running: (name: string, session: string) => Promise<Agent>;
}

/**
 * Agents ready to retire before the round, so a retirement measured doesn't include making one: rows.test.ts
 * retires one in each round and four more held whole, rows-actions.ts four.
 */
const READY = 12;

/**
 * An agent with a budget of its own, one it made that spends from it, and one it gave a share; a call by
 * each of the first two, and money moved each way.
 */
export async function budgetActions({
  base,
  keys,
  me,
  repo,
  runner,
  rest,
  tool,
  takenUp,
  running,
}: Access): Promise<readonly Action[]> {
  const personId = Number(
    field(await rest("GET", "/api/v3/user", me.token), "id"),
  );
  const made = async (
    by: string,
    name: string,
    budget?: number,
  ): Promise<{ readonly login: string; readonly id: number }> => {
    const login = String(
      field(
        await rest("POST", "/api/v3/user/agents", by, {
          name,
          repositories: [repo],
          ...(budget === undefined ? {} : { budget_usd: budget }),
        }),
        "login",
      ),
    );
    const user = await rest(
      "GET",
      `/api/v3/users/${encodeURIComponent(login)}`,
      me.token,
    );
    return { login, id: Number(field(user, "id")) };
  };
  const start = (agent: string, on: string): Promise<unknown> =>
    tool(me, "start_agent", {
      agent,
      message: "work",
      runner: on,
      goal: { text: "Keep the books" },
      fresh: true,
    });

  const keeper = await made(me.token, "keeper", 1000);
  // Those it makes are given the repository, so it has to have it.
  await rest(
    "PUT",
    `/api/v3/repos/${repo}/collaborators/${encodeURIComponent(keeper.login)}`,
    me.token,
    { permission: "push" },
  );
  // A start on githost makes its calls the engine's to count. The serve runs no containers, so that
  // session ends at once; the keeper's next is on the computer, for a token of its own.
  await start(keeper.login, "githost");
  for (let tries = 0; ; tries++)
    try {
      await start(keeper.login, runner);
      break;
    } catch (e) {
      if (tries === 20) throw e;
      await new Promise((done) => setTimeout(done, 500));
    }
  const keeping = await running(keeper.login, await takenUp("keeper"));
  const below = await made(keeping.token, "below");
  await start(below.login, "githost");
  const given = await made(keeping.token, "given", 100);
  const leaving: string[] = [];
  const leaver = async (): Promise<string> =>
    (await made(keeping.token, "leaver" + crypto.randomUUID().slice(0, 8), 1))
      .login;
  for (let i = 0; i < READY; i++) leaving.push(await leaver());

  const ring = keysIn(keys).service.engine;
  if (ring === undefined)
    throw new Error("the serve's state has no engine key");
  const engineKey = await importSigningKey(ring, {
    iss: "engine",
    ring: "service",
  });
  // As the engine's outbox numbers an agent's reports (apps/engine/src/spend-outbox.ts).
  const streams = new Map<number, { readonly id: string; seq: number }>();
  /** One call to Claude by `agent`, let go by `budgetId`, as the engine tells what it used. */
  const called = async (agent: number, budgetId: number): Promise<void> => {
    const now = Date.now();
    const stream = streams.get(agent) ?? { id: crypto.randomUUID(), seq: 0 };
    streams.set(agent, stream);
    stream.seq++;
    const claim = await signClaims(
      engineKey,
      {
        sub: { kind: "service", purpose: "container", for: agent },
        aud: ["auth"],
        exp: now + 60_000,
        rid: crypto.randomUUID(),
      },
      now,
    );
    const res = await fetch(base + "/api/runner/claude/used", {
      method: "POST",
      headers: {
        Authorization: "Bearer " + claim,
        "Content-Type": "application/json",
        "x-githost-owner": String(personId),
      },
      body: JSON.stringify({
        agent,
        stream: stream.id,
        seq: stream.seq,
        call: crypto.randomUUID(),
        at: now,
        budgetId,
        usage: {
          model: "claude-opus-5-5",
          input: 100,
          output: 100,
          cacheCreation: 0,
          cacheRead: 0,
          cacheCreation1h: 0,
        },
      }),
    });
    if (!res.ok)
      throw new Error(
        `a call's cost: ${String(res.status)} ${(await res.text()).slice(0, 400)}`,
      );
  };
  const budgetOf = (login: string): string =>
    `/api/v3/users/${encodeURIComponent(login)}/budget`;
  const numberOf = async (login: string): Promise<number> =>
    Number(field(await rest("GET", budgetOf(login), me.token), "budget_usd"));
  const fundedAgain = (): Promise<unknown> =>
    tool(me, "fund", { agent: keeper.login, amount_usd: 1, key: "again" });
  await fundedAgain();
  let budget = await numberOf(given.login);
  return [
    {
      name: "budget: a call to Claude, from its own budget",
      // At its costliest run: the first call of a day, session, goal or model inserts its ledger
      // entry, 23 R 5 W. A later call adds to that entry, about 21 R 2 W.
      // A cold wake of the account reads its newest close and the days still open (ledger-sql.ts booksOf):
      // all of this world's ledger, about 55 rows, since it spends today only, and the round can find it
      // cold. Closed days aren't read, however many (githost/githost#357).
      rows: { read: 24 + 55, written: 6 },
      act: () => called(keeper.id, keeper.id),
    },
    {
      name: "budget: a call to Claude, from the budget above",
      // At its costliest run: the call that queues what its home is told (budget/told), at most one
      // every five minutes, 32 R 7 W. Any other, 4 W.
      // A cold wake of the account reads its newest close and the days still open (ledger-sql.ts booksOf):
      // all of this world's ledger, since it spends today only, and the round can find it cold: on main's
      // rows suite (2026-12-20) 92 R in all, 68 at POST /budget/below/spend and 24 at POST /usage/claude.
      // That's the size of the day this suite has spent by then, not a growth: closed days aren't read,
      // however many (githost/githost#357).
      rows: { read: 35 + 70, written: 8 },
      act: () => called(below.id, keeper.id),
    },
    {
      name: "budget: a person funds an agent",
      // Counted by cause, at its costliest run (2026-12-20): 161 R / 39 W, of which what both accounts
      // are told (budget/told and stream/deliver, each ×2: 66 R / 24 W) and the Tenants' delivery
      // (32 / 7) sometimes ran in the next run's window, where the cheapest of three left them out.
      // A round that finds the agent's account cold adds its ledger up too, as for a call to Claude: 197 R, 54 of
      // them that, in two runs on GitHub's machines (2026-12-24).
      rows: { read: 195 + 55, written: 47 },
      act: () =>
        rest("POST", budgetOf(keeper.login), me.token, { amount_usd: 1 }),
    },
    {
      name: "budget: a person's funding, asked again",
      act: () => fundedAgain(),
    },
    {
      name: "budget: an agent hands some on to one it made",
      // Counted by cause, at its costliest run on main (2026-12-20): 230 R / 64 W, with budget/told,
      // replication/deliver and stream/deliver ×3 each. Two are this act's: its budget's telling and the
      // one given. The third was the act before it, a telling sent again 5 s later and charged to this
      // window, until the suite drained each run's queues before and after (rows.ts actionsDrained).
      // A cold wake of the account reads its newest close and the days still open (ledger-sql.ts booksOf):
      // all of this world's ledger, about 55 rows, since it spends today only, and the round can find it
      // cold. Closed days aren't read, however many (githost/githost#357).
      // What lands is recorded in the audit log of the agent given it (githost#732): 304 R / 65 W, 2026-12-21.
      // Both accounts can be cold, in all three runs on a slow machine: 318 R, 80 of them the two ledgers (2026-12-22).
      rows: { read: 250 + 2 * 45, written: 68 },
      act: async () => {
        await rest("POST", budgetOf(given.login), keeping.token, {
          amount_usd: 1,
        });
        budget += 1;
      },
    },
    {
      name: "budget: an agent lowers one it made, and gets it back",
      // Counted by cause, at its costliest run (2026-12-20): 162 R / 49 W, with what both accounts are
      // told and the Tenants' delivery always counted, as for handing some on.
      // With each side's record in the audit log (githost#732): 207 R / 66 W, 2026-12-21.
      // 208 R alone, statement by statement (rows-actions.ts, 2026-12-21): each account also looks for a line
      // that asks a person for money, which money moving may settle (githost#730). 212 R in two full
      // runs on GitHub's machines, where an account slept between runs and read itself in again.
      // And its place in each Tenant's log by when: 2 more written.
      // A round that finds an account cold adds its ledger up too, as for handing some on: 243 R, 26 of them that.
      // Both can be cold here too.
      rows: { read: 215 + 2 * 45, written: 70 },
      act: async () => {
        await rest("PUT", budgetOf(given.login), keeping.token, {
          budget_usd: budget - 1,
          was_usd: budget,
        });
        budget -= 1;
      },
    },
    {
      name: "budget: an agent with a share retires",
      // Counted by cause, at its costliest run (2026-12-20): 356 R / 141 W; 338 R / 134 W on average.
      // The count of each agent's repositories (views/agent-reach), which the retirement causes, runs
      // on its own timer, so it lands in some runs and not in others.
      // With the audit log's record of what goes back (githost#732): 426 R, 2026-12-21.
      // 426 to 431 R over three runs to 2026-12-22, by how many timers and copies land in one. Then 442: each time
      // the Tenant hears of the retirement it lets go of the agent's keys, of accounts and their names too (#757).
      // Then 462 R / 161 W: it also adds what the agent's time cost to the budgets above it (#456).
      rows: { read: 480, written: 170 },
      act: async () => {
        await tool(keeping, "retire_agent", {
          agent: leaving.pop() ?? (await leaver()),
        });
      },
    },
  ];
}

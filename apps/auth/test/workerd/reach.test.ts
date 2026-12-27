// GET /session/reach at an agent's Account (session-ops.ts reachOf): what a front needs for a
// comment box: the agent's own rows, and whether the viewer may read its sessions. The front judges
// the repository (whether the viewer reads it and the agent works there, the goal's title).
import type { SqlStorage } from "@cloudflare/workers-types";
import { env, runInDurableObject } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import * as Account from "../../src/account/account.ts";
import * as AccountSql from "../../src/account/account-sql.ts";
import * as Budget from "../../src/budget/budget.ts";
import * as Money from "./money.ts";
import * as Machine from "../../src/machine/machine.ts";
import type * as Session from "../../src/session/session.ts";
import { ACCOUNT_ROUTES } from "../../src/routes.ts";
import { SESSION_FIXTURES } from "../fixtures/session.ts";
import {
  ACCOUNTS,
  type Account as FixtureAccount,
} from "../fixtures/fixture.ts";
import {
  makeWorld,
  principalSeal,
  serviceSeal,
  setMembers,
  storeRunner,
} from "./replay.ts";

const AGENT = ACCOUNTS.agent;

async function call(
  bearer: string,
  method: string,
  path: string,
  body: unknown,
): Promise<{ status: number; body: unknown }> {
  const response = await env.AccountDomain.getByName(
    Account.objectName({ accountId: AGENT }),
  ).fetch("https://auth" + path, {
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
    body: text === "" ? null : (JSON.parse(text) as unknown),
  };
}

/** The reach read, as a front acting on `viewer`'s seal. */
async function reach(
  viewer: FixtureAccount,
): Promise<{ status: number; body: unknown }> {
  const on = await principalSeal(viewer, "session");
  return await call(
    await serviceSeal("web", "reach", { on }),
    "GET",
    "/session/reach",
    null,
  );
}

async function inAgent(f: (sql: SqlStorage) => void): Promise<void> {
  await runInDurableObject(
    env.AccountDomain.getByName(Account.objectName({ accountId: AGENT })),
    (_instance, state) => {
      f(state.storage.sql);
    },
  );
}

describe("GET /session/reach", () => {
  it("calls only the budgets above it, and for whether the viewer reads its sessions", () => {
    const row = ACCOUNT_ROUTES.find(
      (r) => r.method === "GET" && r.path === "/session/reach",
    );
    expect(row?.subrequests).toBe(Budget.MAX_PASSES + 2);
  });

  it("says its live session, its spent budget and who manages it; a retired agent is gone", async () => {
    await makeWorld(SESSION_FIXTURES.start);
    await storeRunner("person", false);

    // Nothing live: no session, and its person manages it while a stranger doesn't.
    expect(await reach("person")).toEqual({
      status: 200,
      body: {
        ownerId: ACCOUNTS.person,
        creatorId: ACCOUNTS.person,
        chain: [ACCOUNTS.person],
        session: null,
        halted: false,
        held: null,
        limitedUntil: null,
        startsAgain: false,
        unheardAt: null,
        asks: false,
        exhausted: false,
        manage: true,
        sees: true,
      } satisfies Session.Reach,
    });
    expect((await reach("stranger")).body).toMatchObject({
      manage: false,
      sees: false,
    });

    // Started: its state and goal.
    const started = await call(
      await principalSeal("person", "session"),
      "POST",
      "/session",
      {
        runner: null,
        goal: { repo: "mona/site", number: 7 },
        message: null,
        fresh: false,
        resume: false,
      },
    );
    expect(started.status, JSON.stringify(started.body)).toBe(202);
    expect((await reach("stranger")).body).toMatchObject({
      session: {
        state: "starting",
        goal: { repo: "mona/site", number: 7 },
        machine: false,
      },
      manage: false,
    });

    // On a person's own machine, it says so: asleep there, githost can't wake it.
    await inAgent((sql) => {
      sql.exec("UPDATE Session SET runner = ?", Machine.runnerOf("m1"));
    });
    expect((await reach("person")).body).toMatchObject({
      session: { machine: true },
    });

    // Running with nothing taking its messages: since when, to whoever may read its sessions and nobody else.
    const unheard = Date.now() - 120_000;
    await inAgent((sql) => {
      sql.exec("UPDATE Session SET state = 'running', unheardAt = ?", unheard);
    });
    expect((await reach("person")).body).toMatchObject({ unheardAt: unheard });
    expect((await reach("stranger")).body).toMatchObject({
      sees: false,
      unheardAt: null,
    });

    // The same with a question open: that's what it waits on, not a restart.
    await inAgent((sql) => {
      sql.exec(
        "UPDATE Session SET asking = ?",
        JSON.stringify({ for: "permission", since: unheard }),
      );
    });
    expect((await reach("person")).body).toMatchObject({
      unheardAt: null,
      asks: true,
    });
    expect((await reach("stranger")).body).toMatchObject({ asks: false });
    await inAgent((sql) => {
      sql.exec("UPDATE Session SET asking = NULL");
    });

    // Asleep on a Claude usage limit: when that resets, to whoever may read its sessions and nobody else.
    const resets = Date.now() + 3_600_000;
    await inAgent((sql) => {
      sql.exec("UPDATE Session SET state = 'asleep', waitsUntil = ?", resets);
    });
    expect((await reach("person")).body).toMatchObject({
      session: { state: "asleep" },
      limitedUntil: resets,
      unheardAt: null,
    });
    expect((await reach("stranger")).body).toMatchObject({
      sees: false,
      limitedUntil: null,
    });

    // Ended by its person: what they write starts it again, and a stranger's words don't.
    const ended = Date.now() - 60_000;
    await inAgent((sql) => {
      sql.exec(
        "UPDATE Session SET state = 'ended', runner = 'githost', startedAt = ?, since = ?, endedAt = ?, endedBy = ?, " +
          "stopCause = 'stopped', nativeId = 'n1', waitsUntil = NULL",
        ended - 60_000,
        ended,
        ended,
        ACCOUNTS.person,
      );
    });
    expect((await reach("person")).body).toMatchObject({
      session: null,
      halted: false,
      startsAgain: true,
    });
    expect((await reach("stranger")).body).toMatchObject({
      startsAgain: false,
    });
    // Ended by itself: it waits to be started.
    await inAgent((sql) => {
      sql.exec("UPDATE Session SET endedBy = NULL");
    });
    expect((await reach("person")).body).toMatchObject({ startsAgain: false });

    // Made by an agent the stranger is in the chain of: the stranger manages it. Its budget spent,
    // it's exhausted.
    await inAgent((sql) => {
      sql.exec(
        "INSERT OR REPLACE INTO AgentTree (accountId, creatorId, chain) VALUES (?, ?, ?)",
        AGENT,
        ACCOUNTS.stranger,
        JSON.stringify([ACCOUNTS.stranger, ACCOUNTS.person]),
      );
    });
    await Money.inAccount(AGENT, (context) => {
      Money.given(context, 10);
      Money.spent(context, 10);
    });
    expect((await reach("stranger")).body).toMatchObject({
      creatorId: ACCOUNTS.stranger,
      chain: [ACCOUNTS.stranger, ACCOUNTS.person],
      exhausted: true,
      manage: true,
    });

    // A principal's own seal isn't a front's: refused.
    expect(
      (
        await call(
          await principalSeal("person", "session"),
          "GET",
          "/session/reach",
          null,
        )
      ).status,
    ).toBe(403);

    // Retired: as if there were no such agent.
    await inAgent((sql) => {
      AccountSql.update(sql, { accountId: AGENT, retiredAt: 2 });
    });
    expect((await reach("person")).status).toBe(404);
  });

  // `sees` is what a front says "assigning it starts it" by (packages/rest reach.ts `can_start`), so it has to follow
  // who may start an agent (StopOps.standingsOf), which `manage` doesn't.
  it("of an organization's agent: an owner outside its chain sees it, and its maker no more once they've left", async () => {
    await makeWorld(SESSION_FIXTURES.start);
    await storeRunner("person", false);
    await inAgent((sql) => {
      sql.exec("UPDATE Account SET ownerId = ?", ACCOUNTS.org);
    });
    await setMembers("org", ["stranger"], ["person"]);
    expect((await reach("stranger")).body).toMatchObject({
      manage: false,
      sees: true,
    });
    expect((await reach("person")).body).toMatchObject({
      manage: true,
      sees: true,
    });
    await setMembers("org", ["stranger"], []);
    expect((await reach("person")).body).toMatchObject({
      manage: true,
      sees: false,
    });
  });
});

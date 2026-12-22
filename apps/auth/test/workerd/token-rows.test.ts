// What making a personal token reads and writes: no more beside the ended ones an account keeps for
// 90 days.
import type { SqlStorage } from "@cloudflare/workers-types";
import { reads } from "@githost/directory/d1";
import { env, runInDurableObject } from "cloudflare:test";
import { expect, it } from "vitest";
import { AccountDomain } from "../../src/account/account-domain.ts";
import * as CredentialActor from "../../src/credential/credential-actor.ts";
import * as CredentialSql from "../../src/credential/credential-sql.ts";
import * as EndingOps from "../../src/credential/ending-ops.ts";
import type * as Account from "../../src/account/account.ts";
import * as EndingSql from "../../src/credential/ending-sql.ts";
import { RATELIMIT_FIXTURES } from "../fixtures/ratelimit.ts";
import { makeWorld, principalSeal, stubOf } from "./replay.ts";
import { expectWithin, spentBy } from "./rows-spent.ts";

interface Rows {
  readonly read: number;
  readonly written: number;
}

type Cursor = ReturnType<SqlStorage["exec"]>;

/** Every cursor the agent's Account makes from now on, kept to be summed. */
async function countAgentRows(): Promise<() => Rows> {
  const cursors: { readonly query: string; readonly cursor: Cursor }[] = [];
  await runInDurableObject(stubOf("agent"), (instance, state) => {
    if (!(instance instanceof AccountDomain)) throw new Error("not an Account");
    const sql = instance.context?.sql ?? state.storage.sql;
    const exec = sql.exec.bind(sql);
    Object.defineProperty(sql, "exec", {
      configurable: true,
      value: (query: string, ...bindings: unknown[]): Cursor => {
        const cursor = exec(query, ...bindings);
        cursors.push({ query, cursor });
        return cursor;
      },
    });
  });
  return () => {
    const rows = cursors.reduce(
      (sum, { cursor }) => ({
        read: sum.read + cursor.rowsRead,
        written: sum.written + cursor.rowsWritten,
      }),
      { read: 0, written: 0 },
    );
    // By statement, so what the floor's other steps remove (the schema scans) shows apart.
    const by = new Map<string, Rows>();
    for (const { query, cursor } of cursors) {
      const key = query.replace(/\s+/g, " ").slice(0, 70);
      const was = by.get(key) ?? { read: 0, written: 0 };
      by.set(key, {
        read: was.read + cursor.rowsRead,
        written: was.written + cursor.rowsWritten,
      });
    }
    for (const [query, r] of by)
      console.log(
        "  " + String(r.read) + " R " + String(r.written) + " W  " + query,
      );
    cursors.length = 0;
    return rows;
  };
}

/** The agent makes itself a fine-grained token. */
async function makeToken(): Promise<void> {
  const response = await stubOf("agent").fetch("https://auth/tokens", {
    method: "POST",
    headers: {
      Authorization: "Bearer " + (await principalSeal("agent", "session")),
      "Content-Type": "application/json",
    },
    body: JSON.stringify({
      name: "ci",
      full: false,
      permissions: { contents: "read" },
      repositories: [7],
      refs: null,
      paths: null,
      agentsOrg: null,
      expires: { kind: "default" },
    }),
  });
  expect(response.status, await response.text()).toBe(201);
}

/** Give the agent `count` tokens revoked `ago` (30 days: still kept), and each ended. */
async function keepEnded(count: number, ago = 30 * 86_400_000): Promise<void> {
  await runInDurableObject(stubOf("agent"), (_instance, state) => {
    const { sql } = state.storage;
    const at = Date.now() - ago;
    sql.exec("INSERT INTO audit_act (id, head, homes) VALUES (1, '{}', '[]')");
    for (let i = 0; i < count; i++) {
      const id = crypto.randomUUID();
      sql.exec(
        "INSERT INTO Token SELECT accountId, ?1, kind, name, ?1, full, permissions, repositories, refs, " +
          "paths, ?2, lastUsedAt, ?2, createdAt, openedBy, madeBy, agentsOrg, madeWith, ownHands, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, 0 " +
          "FROM Token WHERE kind = 'p' LIMIT 1",
        id,
        at,
      );
    }
    sql.exec("DELETE FROM audit_act");
  });
}

it("reads one row more for each live token, and none for the ended ones kept", async () => {
  await makeWorld(RATELIMIT_FIXTURES.anAgentLeasesFromItsOwnerSSharedBucket);
  const rows = await countAgentRows();
  await makeToken();
  const first = rows();
  // Its first ended token schedules the pass that removes them, once.
  await keepEnded(1);
  await makeToken();
  rows();
  await makeToken();
  const few = rows();
  await keepEnded(60);
  rows();
  await makeToken();
  const many = rows();
  console.log(
    "first " + JSON.stringify(first),
    "beside 1 ended " + JSON.stringify(few),
    "beside 61 " + JSON.stringify(many),
  );
  expect(many).toEqual({ read: few.read + 1, written: few.written });
});

it("walks to what a token made, by its line and not the account's tokens", async () => {
  await makeWorld(RATELIMIT_FIXTURES.anAgentLeasesFromItsOwnerSSharedBucket);
  await makeToken();
  await keepEnded(200);
  const measure = async (line: number): Promise<number> =>
    await runInDurableObject(stubOf("agent"), (_instance, state) => {
      const { sql } = state.storage;
      sql.exec(
        "INSERT INTO audit_act (id, head, homes) VALUES (1, '{}', '[]')",
      );
      const { accountId } = sql
        .exec<{ accountId: number }>("SELECT accountId FROM Token LIMIT 1")
        .one();
      // Each made by the one before, all run out: nothing to revoke, so this is the walk alone.
      const root = crypto.randomUUID();
      let maker = root;
      for (let i = 0; i < line; i++) {
        const id = crypto.randomUUID();
        sql.exec(
          "INSERT INTO Token SELECT accountId, ?1, kind, name, ?1, full, permissions, repositories, refs, " +
            "paths, 1, lastUsedAt, NULL, createdAt, openedBy, madeBy, agentsOrg, madeWith, ownHands, NULL, NULL, NULL, NULL, ?2, NULL, NULL, NULL, NULL, 0 " +
            "FROM Token WHERE kind = 'p' LIMIT 1",
          id,
          maker,
        );
        maker = id;
      }
      const cursor = sql.exec(
        CredentialSql.REVOKE_MADE_WITH,
        accountId,
        root,
        Date.now(),
        Date.now(),
        20,
      );
      expect(cursor.toArray()).toEqual([]);
      sql.exec("DELETE FROM audit_act");
      return cursor.rowsRead;
    });
  const none = await measure(0);
  const fifty = await measure(50);
  console.log("the walk: none " + String(none) + ", 50 " + String(fifty));
  expect(none).toBeLessThanOrEqual(10);
  expect(fifty - none).toBeLessThanOrEqual(50 * 8);
});

it("finds when a live token was last used, whatever ended ones are kept", async () => {
  await makeWorld(RATELIMIT_FIXTURES.anAgentLeasesFromItsOwnerSSharedBucket);
  await makeToken();
  const now = Date.now();
  const used = async (): Promise<number | null> =>
    await runInDurableObject(stubOf("agent"), (_instance, state) => {
      const { sql } = state.storage;
      const { accountId } = sql
        .exec<{ accountId: number }>("SELECT accountId FROM Token LIMIT 1")
        .one();
      return EndingSql.selectLastUsed(sql, accountId, now);
    });
  /** When its tokens were last used: those that never end, those yet to, and the ended. */
  const set = async (
    endless: number | null,
    dated: number | null,
    ended: number | null,
  ): Promise<void> => {
    await runInDurableObject(stubOf("agent"), (_instance, state) => {
      const { sql } = state.storage;
      sql.exec(
        "INSERT INTO audit_act (id, head, homes) VALUES (1, '{}', '[]')",
      );
      sql.exec(
        "UPDATE Token SET lastUsedAt = CASE WHEN revokedAt IS NOT NULL THEN ?1 " +
          "WHEN expiresAt IS NULL THEN ?2 ELSE ?3 END WHERE kind = 'p'",
        ended,
        endless,
        dated,
      );
      sql.exec("DELETE FROM audit_act");
    });
  };
  await makeToken();
  // One of the two ends tomorrow.
  await runInDurableObject(stubOf("agent"), (_instance, state) => {
    const { sql } = state.storage;
    sql.exec("INSERT INTO audit_act (id, head, homes) VALUES (1, '{}', '[]')");
    sql.exec(
      "UPDATE Token SET expiresAt = ? WHERE tokenId = (SELECT min(tokenId) FROM Token WHERE kind = 'p')",
      now + 86_400_000,
    );
    sql.exec("DELETE FROM audit_act");
  });
  await keepEnded(1);
  const kinds = await runInDurableObject(stubOf("agent"), (_instance, state) =>
    state.storage.sql
      .exec<{ endless: number; dated: number }>(
        "SELECT sum(expiresAt IS NULL) AS endless, sum(expiresAt > ?) AS dated FROM Token " +
          "WHERE kind = 'p' AND revokedAt IS NULL",
        now,
      )
      .one(),
  );
  expect(kinds).toEqual({ endless: 1, dated: 1 });
  await set(null, null, 300);
  expect(await used()).toBeNull();
  await set(100, 200, 300);
  expect(await used()).toBe(200);
  await set(250, 200, 300);
  expect(await used()).toBe(250);

  const rows = await countAgentRows();
  await used();
  const few = rows();
  await keepEnded(60);
  rows();
  await used();
  expect(rows()).toEqual(few);
});

it("deletes a full page of ended tokens within what credential/retention declares", async () => {
  await makeWorld(RATELIMIT_FIXTURES.anAgentLeasesFromItsOwnerSSharedBucket);
  await makeToken();
  // Ended long enough ago to be due.
  await keepEnded(CredentialSql.RETENTION_PAGE + 50, 100 * 86_400_000);
  const step = async (): Promise<{ read: number; written: number }> =>
    await runInDurableObject(stubOf("agent"), async (instance) => {
      if (!(instance instanceof AccountDomain))
        throw new Error("not an Account");
      const context = instance.initContext(
        reads(env.directory),
        reads(env.signin),
      );
      if (context === undefined) throw new Error("not constructed");
      const { accountId } = context.entity;
      const generation =
        (CredentialSql.selectRetention(context.sql, accountId)?.generation ??
          0) + 1;
      CredentialSql.upsertRetention(context.sql, {
        accountId,
        dueAt: Date.now(),
        generation,
      });
      return await spentBy(context, (c) =>
        CredentialActor.receive(
          { context: c },
          { type: "credential/retention", generation },
        ),
      );
    });
  expectWithin("credential/retention", await step());
  expectWithin("credential/retention", await step());
});

it("tells a person of many agents' tokens ending together in one notice, a page of them a message", async () => {
  await makeWorld(RATELIMIT_FIXTURES.anAgentLeasesFromItsOwnerSSharedBucket);
  const endsAt = Date.now() + 3 * 86_400_000;
  const count = EndingOps.TELL_PAGE + 30;
  const inPerson = async <R>(
    run: (context: Account.Context) => R | Promise<R>,
  ): Promise<R> =>
    await runInDurableObject(stubOf("person"), async (instance) => {
      if (!(instance instanceof AccountDomain))
        throw new Error("not an Account");
      const context = instance.initContext(
        reads(env.directory),
        reads(env.signin),
      );
      if (context === undefined) throw new Error("not constructed");
      return await run(context);
    });
  await inPerson((context) => {
    for (let i = 0; i < count; i++)
      context.sql.exec(
        "INSERT INTO EndingAgent (agentId, login, chain, endsAt, warning, madeAt, usedAt, told) VALUES (?, ?, '[]', ?, 'week', 0, NULL, 0)",
        1_073_900_000 + i,
        "person/a" + String(i),
        endsAt,
      );
  });
  const step = async (quiet: boolean) =>
    await inPerson(
      async (context) =>
        await spentBy(context, (c) =>
          CredentialActor.receive(
            { context: c },
            quiet
              ? {
                  type: "credential/ending-notice",
                  endsAt,
                  warning: "week",
                  quiet: true,
                }
              : { type: "credential/ending-notice", endsAt, warning: "week" },
          ),
        ),
    );
  const notices = () =>
    inPerson(
      (context) =>
        context.sql
          .exec<{ n: number }>(
            "SELECT count(*) AS n FROM EndingAgent WHERE told = 0",
          )
          .one().n,
    );
  expectWithin("credential/ending-notice", await step(false));
  expect(await notices()).toBe(30);
  expectWithin("credential/ending-notice", await step(true));
  expect(await notices()).toBe(0);
});

it("carries on a page of agents within what credential/carry declares, however many were pressed for", async () => {
  await makeWorld(RATELIMIT_FIXTURES.anAgentLeasesFromItsOwnerSSharedBucket);
  const until = Date.now() + 30 * 86_400_000;
  const inPerson = async <R>(
    run: (context: Account.Context) => R | Promise<R>,
  ): Promise<R> =>
    await runInDurableObject(stubOf("person"), async (instance) => {
      if (!(instance instanceof AccountDomain))
        throw new Error("not an Account");
      const context = instance.initContext(
        reads(env.directory),
        reads(env.signin),
      );
      if (context === undefined) throw new Error("not constructed");
      return await run(context);
    });
  // Agents that aren't there: each refuses, and keeps its place in the list with what it said.
  await inPerson((context) => {
    for (let i = 0; i < 40; i++)
      context.sql.exec(
        "INSERT INTO EndingAgent (agentId, login, chain, endsAt, warning, madeAt, usedAt, told, until) VALUES (?, ?, '[]', ?, 'week', 0, NULL, 1, ?)",
        1_073_950_000 + i,
        "person/c" + String(i),
        until - 20 * 86_400_000,
        until,
      );
  });
  const step = async (after: number) =>
    await inPerson(
      async (context) =>
        await spentBy(context, (c) =>
          CredentialActor.receive(
            { context: c },
            { type: "credential/carry", after },
          ),
        ),
    );
  expectWithin("credential/carry", await step(0));
  expectWithin("credential/carry", await step(1_073_950_000 + 7));
});

it("wakes to warn that an agent's tokens end within what credential/ending declares", async () => {
  await makeWorld(RATELIMIT_FIXTURES.anAgentLeasesFromItsOwnerSSharedBucket);
  await makeToken();
  await keepEnded(60);
  const step = async () =>
    await runInDurableObject(stubOf("agent"), async (instance) => {
      if (!(instance instanceof AccountDomain))
        throw new Error("not an Account");
      const context = instance.initContext(
        reads(env.directory),
        reads(env.signin),
      );
      if (context === undefined) throw new Error("not constructed");
      const { sql } = context;
      const accountId = context.entity.accountId;
      // Its last token ends in three days, inside the week's warning.
      sql.exec(
        "INSERT INTO audit_act (id, head, homes) VALUES (1, '{}', '[]')",
      );
      sql.exec(
        "UPDATE Token SET expiresAt = ? WHERE kind = 'p' AND revokedAt IS NULL",
        Date.now() + 3 * 86_400_000,
      );
      sql.exec("DELETE FROM audit_act");
      const generation =
        (EndingSql.selectWake(sql, accountId)?.generation ?? 0) + 1;
      EndingSql.upsertWake(sql, {
        accountId,
        dueAt: Date.now(),
        generation,
        toldEnd: null,
      });
      return await spentBy(context, (c) =>
        CredentialActor.receive(
          { context: c },
          { type: "credential/ending", generation },
        ),
      );
    });
  expectWithin("credential/ending", await step());
});

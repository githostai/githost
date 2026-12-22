// What a queued message's handler reads and writes, counted at its own SQL, and held to what its type declares.
import type { SqlStorage } from "@cloudflare/workers-types";
import { Budget, budgeted } from "@githost/lib/subrequest-budget";
import { expect } from "vitest";
import * as AccountActor from "../../src/account/account-actor.ts";
import type * as Account from "../../src/account/account.ts";

interface Spent {
  readonly read: number;
  readonly written: number;
}

/** The rows `run` reads and writes through the SQL it's given. */
async function counted(
  of: SqlStorage,
  run: (sql: SqlStorage) => unknown,
): Promise<Spent> {
  const cursors: { rowsRead: number; rowsWritten: number }[] = [];
  await run(
    new Proxy(of, {
      get: (target, name) =>
        name === "exec"
          ? (query: string, ...binds: unknown[]) => {
              const cursor = target.exec(query, ...binds);
              cursors.push(cursor);
              return cursor;
            }
          : (Reflect.get(target, name) as unknown),
    }),
  );
  return {
    read: cursors.reduce((n, c) => n + c.rowsRead, 0),
    written: cursors.reduce((n, c) => n + c.rowsWritten, 0),
  };
}

/** The rows `run` reads and writes through the context it's given. */
const spentBy = (
  context: Account.Context,
  run: (context: Account.Context) => unknown,
): Promise<Spent> => counted(context.sql, (sql) => run({ ...context, sql }));

/**
 * The calls `run` makes through the bindings of the context it's given, held to what `type` declares: its cost
 * alone, without the retry the drain allows every message. A receiver with no bound is stopped at 100.
 */
async function callsWithin(
  type: keyof typeof AccountActor.policies,
  context: Account.Context,
  run: (context: Account.Context) => unknown,
): Promise<number> {
  const calls = new Budget(100);
  await run({ ...context, env: budgeted(context.env, calls) });
  expect(
    calls.used,
    type + " calls: " + JSON.stringify(calls.spent()),
  ).toBeLessThanOrEqual(AccountActor.policies[type].cost);
  return calls.used;
}

/** Within what `type` declares, for a run of `items`. */
function expectWithin(
  type: keyof typeof AccountActor.policies,
  spent: Spent,
  items = 0,
): void {
  const rows = AccountActor.policies[type].rows;
  const most = (of: "read" | "written"): number =>
    (rows?.[of] ?? 0) + items * (rows?.each?.[of] ?? 0);
  expect(spent.read, type + " read").toBeLessThanOrEqual(most("read"));
  expect(spent.written, type + " written").toBeLessThanOrEqual(most("written"));
}

export { callsWithin, counted, expectWithin, spentBy };

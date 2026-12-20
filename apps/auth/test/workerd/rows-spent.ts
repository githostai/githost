// What a queued message's handler reads and writes, counted at its own SQL, and held to what its type declares.
import { expect } from "vitest";
import * as AccountActor from "../../src/account/account-actor.ts";
import type * as Account from "../../src/account/account.ts";

interface Spent {
  readonly read: number;
  readonly written: number;
}

/** The rows `run` reads and writes through the context it's given. */
async function spentBy(
  context: Account.Context,
  run: (context: Account.Context) => unknown,
): Promise<Spent> {
  const cursors: { rowsRead: number; rowsWritten: number }[] = [];
  const sql = new Proxy(context.sql, {
    get: (target, name) =>
      name === "exec"
        ? (query: string, ...binds: unknown[]) => {
            const cursor = target.exec(query, ...binds);
            cursors.push(cursor);
            return cursor;
          }
        : (Reflect.get(target, name) as unknown),
  });
  await run({ ...context, sql });
  return {
    read: cursors.reduce((n, c) => n + c.rowsRead, 0),
    written: cursors.reduce((n, c) => n + c.rowsWritten, 0),
  };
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

export { expectWithin, spentBy };

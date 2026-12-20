// What one Account's SQL reads and writes from now on, counted as Cloudflare bills it (row-meter's way):
// every cursor its SQL makes, its rowsRead and rowsWritten summed once asked.
import type { SqlStorage } from "@cloudflare/workers-types";
import { runInDurableObject } from "cloudflare:test";
import { AccountDomain } from "../../src/account/account-domain.ts";
import type { Account as FixtureAccount } from "../fixtures/fixture.ts";
import { ACCOUNT_ROUTES, OBJECT_ROWS } from "../../src/routes.ts";
import { expect } from "vitest";
import { stubOf } from "./replay.ts";

interface Rows {
  readonly read: number;
  readonly written: number;
}

/** A statement an Account ran, with what it was bound to. */
interface Statement {
  readonly query: string;
  readonly bindings: readonly unknown[];
}

type Cursor = ReturnType<SqlStorage["exec"]>;

/**
 * Count every cursor `account`'s Account makes from now on. The function returned sums them, by
 * statement too (`by`, its first 70 characters), gives the statements themselves, and starts the
 * count again.
 */
async function countRowsAt(account: FixtureAccount): Promise<
  () => Rows & {
    readonly by: ReadonlyMap<string, Rows>;
    readonly statements: readonly Statement[];
  }
> {
  const cursors: {
    readonly query: string;
    readonly bindings: readonly unknown[];
    readonly cursor: Cursor;
  }[] = [];
  await runInDurableObject(stubOf(account), (instance, state) => {
    if (!(instance instanceof AccountDomain)) throw new Error("not an Account");
    const sql = instance.context?.sql ?? state.storage.sql;
    const exec = sql.exec.bind(sql);
    Object.defineProperty(sql, "exec", {
      configurable: true,
      value: (query: string, ...bindings: unknown[]): Cursor => {
        const cursor = exec(query, ...bindings);
        cursors.push({ query, bindings, cursor });
        return cursor;
      },
    });
  });
  return () => {
    const by = new Map<string, Rows>();
    let read = 0;
    let written = 0;
    for (const { query, cursor } of cursors) {
      read += cursor.rowsRead;
      written += cursor.rowsWritten;
      const key = query.replace(/\s+/g, " ").slice(0, 70);
      const was = by.get(key) ?? { read: 0, written: 0 };
      by.set(key, {
        read: was.read + cursor.rowsRead,
        written: was.written + cursor.rowsWritten,
      });
    }
    const statements = cursors.map(({ query, bindings }) => ({
      query,
      bindings,
    }));
    cursors.length = 0;
    return { read, written, by, statements };
  };
}

/** How SQLite plans each of `statements` at `account`'s Account: its plan's steps, one line each. */
async function plansAt(
  account: FixtureAccount,
  statements: readonly Statement[],
): Promise<readonly { readonly query: string; readonly plan: string }[]> {
  return await runInDurableObject(stubOf(account), (_instance, state) =>
    statements.map(({ query, bindings }) => ({
      query,
      plan: state.storage.sql
        .exec<{ detail: string }>("EXPLAIN QUERY PLAN " + query, ...bindings)
        .toArray()
        .map((r) => r.detail)
        .join("; "),
    })),
  );
}

/**
 * Hold `rows`, one request's at the Account it called, to what `route` ("METHOD /path" as routes.ts
 * has it) declares past the class's request rows, for a run of `items` where it declares each.
 */
function expectWithinRoute(route: string, rows: Rows, items = 0): void {
  const declared = ACCOUNT_ROUTES.find(
    (r) => r.method + " " + r.path === route,
  )?.rows;
  console.log(
    "ROWS " +
      route +
      ": " +
      String(rows.read) +
      " R, " +
      String(rows.written) +
      " W",
  );
  if (declared === undefined) throw new Error(route + " declares no rows");
  const request = OBJECT_ROWS["AccountDomain"]?.request ?? {
    read: 0,
    written: 0,
  };
  const n = Math.min(items, declared.each?.most ?? 0);
  expect(rows.read, route + " read").toBeLessThanOrEqual(
    declared.read + request.read + (declared.each?.read ?? 0) * n,
  );
  expect(rows.written, route + " written").toBeLessThanOrEqual(
    declared.written + request.written + (declared.each?.written ?? 0) * n,
  );
}

export type { Rows, Statement };
export { countRowsAt, expectWithinRoute, plansAt };

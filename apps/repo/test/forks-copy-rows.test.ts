// A fork's copy of its parent's refs (forks/copy-refs) lists each new pack of a page against what the
// fork lists, read once for the page: read per pack, a page of 1,000 new packs read the list 1,000 times.
import type { SqlStorage } from "@cloudflare/workers-types";
import { expect, it } from "vitest";
import * as ActsSql from "../src/acts/acts-sql.ts";
import * as ForksActor from "../src/forks/forks-actor.ts";
import * as ForksSql from "../src/forks/forks-sql.ts";
import { actOf } from "./fixtures/acts.ts";
import { AGENT, OWNER, withCollab } from "./fixtures/collab-world.ts";

const oid = (n: number): string => n.toString(16).padStart(40, "0");

/** The rows `act`'s statements read on `sql`. */
async function rowsRead(
  sql: SqlStorage,
  act: () => Promise<unknown>,
): Promise<number> {
  const proto = Object.getPrototypeOf(sql) as object;
  const exec: unknown = Reflect.get(proto, "exec");
  if (typeof exec !== "function") throw new Error("no SqlStorage.exec");
  const cursors: { readonly rowsRead: number }[] = [];
  Reflect.set(proto, "exec", function (this: object, ...args: unknown[]) {
    const cursor = Reflect.apply(exec, this, args) as {
      readonly rowsRead: number;
    };
    cursors.push(cursor);
    return cursor;
  });
  try {
    await act();
  } finally {
    Reflect.set(proto, "exec", exec);
  }
  return cursors.reduce((s, c) => s + c.rowsRead, 0);
}

/** What a page of `fresh` packs new to the fork reads, beside one ref. */
async function pageOf(
  fresh: number,
): Promise<{ read: number; listed: number }> {
  return withCollab(async (access) => {
    const { sql } = access.context;
    ForksSql.setNetwork(sql, 1);
    const act = ActsSql.put(sql, actOf(AGENT, OWNER, { role: "write" }));
    const packs = Array.from({ length: fresh }, (_, i) => ({
      key: `r1/p${String(i)}.pack`,
      objects: 1,
      bytes: 1,
      duplicates: 0,
      stray: false,
    }));
    const context = {
      ...access.context,
      entity: { ...access.context.entity, parentId: 1 },
      ports: {
        ...access.context.ports,
        forks: {
          ...access.context.ports.forks,
          refsPage: async () => ({
            refs: [{ name: "refs/heads/main", oid: oid(1), peeled: null }],
            packs,
            after: null,
          }),
          borrow: async () => {},
        },
      },
    };
    const read = await rowsRead(sql, () =>
      ForksActor.receive(
        { context },
        { type: "forks/copy-refs", after: "", act },
      ),
    );
    const listed = sql
      .exec<{ n: number }>("SELECT COUNT(*) AS n FROM packs")
      .one().n;
    return { read, listed };
  });
}

it("lists a page's new packs reading the fork's list once, not once a pack", async () => {
  const small = await pageOf(10);
  const large = await pageOf(400);
  expect([small.listed, large.listed]).toEqual([10, 400]);
  // A few rows for each pack listed, never one for each pack listed before it (400 × 200).
  expect(large.read - small.read).toBeLessThan(390 * 10);
});

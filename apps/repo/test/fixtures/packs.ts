// Packs listed by hand, as a test's starting state.
import type { SqlStorage } from "@cloudflare/workers-types";
import * as PacksSql from "../../src/packs/packs-sql.ts";

/** A pack to list, and how many of its objects the packs listed before it hold. */
type Listed = PacksSql.Def & { readonly duplicates: number };

/** Lists `pack` with its `duplicates` as given: counted against every pack listed now. */
function listPack(sql: SqlStorage, pack: Listed, at: number): void {
  const { duplicates, ...def } = pack;
  const against = PacksSql.select(sql).map((p) => p.key);
  PacksSql.insert(sql, def, { kind: "counted", duplicates, against }, at);
}

/**
 * A test's own write to packs, by hand: run, and the object's cached list forgotten, as PacksSql's
 * own writes do (writePacks), so the next read sees it.
 */
function writePacksByHand(
  sql: SqlStorage,
  query: string,
  ...bindings: unknown[]
): void {
  sql.exec(query, ...bindings);
  PacksSql.forgetPacks(sql);
}

export type { Listed };
export { listPack, writePacksByHand };

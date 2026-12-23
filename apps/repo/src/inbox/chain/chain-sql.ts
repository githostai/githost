// The chain aspect's table: the agent's upward chain, as the
// credential it calls its Inbox with says it, so it's here once the agent has listened or looked, and
// costs no call of its own. One row; an older version changes nothing.
import type { SqlStorage } from "@cloudflare/workers-types";
import type { Migration } from "@githost/lib/migrate";
import migration0002 from "../../../migrations/chain/0002-tables.sql";
import migration0003 from "../../../migrations/chain/0003-no-grant-scope.sql";
import { isIdList, parseText } from "../inbox-json.ts";
import type * as Inbox from "../inbox.ts";

const chainMigrations: readonly Migration[] = [
  { aspect: "chain", version: 2, name: "tables", sql: migration0002 },
  { aspect: "chain", version: 3, name: "no-grant-scope", sql: migration0003 },
];

type ChainRow = {
  readonly owner: number;
  readonly chain: string;
  readonly version: number;
};

/** The chain as last heard; undefined on a person's Inbox, or before the agent first called. */
function selectChain(sql: SqlStorage): Inbox.Chain | undefined {
  const row = sql
    .exec<ChainRow>("SELECT owner, chain, version FROM chain WHERE id = 1")
    .toArray()[0];
  if (row === undefined) return undefined;
  const chain = parseText(row.chain);
  return {
    owner: row.owner,
    chain: isIdList(chain) ? chain : [],
    version: row.version,
  };
}

/** The agent called with this chain: kept when it isn't the one held, or an older one. Whether it was. */
function hearChain(sql: SqlStorage, c: Inbox.Chain): boolean {
  return (
    sql
      .exec(
        "INSERT INTO chain (id, owner, chain, version) VALUES (1, ?, ?, ?) " +
          "ON CONFLICT (id) DO UPDATE SET owner = excluded.owner, chain = excluded.chain, version = excluded.version " +
          "WHERE excluded.version >= chain.version AND (excluded.owner != chain.owner OR excluded.chain != chain.chain) RETURNING id",
        c.owner,
        JSON.stringify(c.chain),
        c.version,
      )
      .toArray().length > 0
  );
}

/**
 * auth says who the agent answers to now: the chain held is put right, and none is made. An agent that has never called
 * holds none, which is what lets a message begin it (threads-ops.ts, githost#813). Whether it changed.
 */
function correctChain(sql: SqlStorage, c: Inbox.Chain): boolean {
  const chain = JSON.stringify(c.chain);
  return (
    sql
      .exec(
        "UPDATE chain SET owner = ?, chain = ?, version = ? " +
          "WHERE id = 1 AND version <= ? AND (owner != ? OR chain != ?) RETURNING id",
        c.owner,
        chain,
        c.version,
        c.version,
        c.owner,
        chain,
      )
      .toArray().length > 0
  );
}

/** The chain as the Tenant's roles take it: everyone above the agent, its owner last. */
const linksOf = (chain: Inbox.Chain): readonly number[] => [
  ...chain.chain.filter((id) => id !== chain.owner),
  chain.owner,
];

export {
  linksOf,
  correctChain as correct,
  chainMigrations as migrations,
  hearChain as hear,
  selectChain as select,
};

// The git aspect's read of the refs aspect's table: the advertisement. It reads; refs-sql.ts writes.
import type { SqlStorage } from "@cloudflare/workers-types";
import type { Ref } from "../packs/packs.ts";
import * as RefsSql from "../refs/refs-sql.ts";

type AdvertisedRow = {
  readonly name: string;
  readonly oid: string;
  readonly peeled: string | null;
};

/**
 * ls-refs' ref-prefix arguments the advertisement narrows by at most; past them, every ref. A query
 * binds at most 100 values in a Durable Object, and this one 2 + 2 for each.
 */
const MAX_PREFIXES = 49;

/** Past every ref name that starts with a prefix: the prefix with the highest code point after it. */
const LAST = String.fromCodePoint(0x10ffff);

const PULLS = "refs/pull/";

/**
 * Which pull requests' heads `prefixes` can name: these alone, or "any" when one stops short of a number's
 * end. A pull's ref is made from its number, so no index finds it by name: without this, a fetch of
 * one branch reads every pull request there has been.
 */
function pullsNamed(prefixes: readonly string[]): readonly number[] | "any" {
  const numbers: number[] = [];
  for (const prefix of prefixes) {
    if (!prefix.startsWith(PULLS)) {
      if (PULLS.startsWith(prefix)) return "any";
      continue;
    }
    const number = /^(\d{1,15})\//.exec(prefix.slice(PULLS.length))?.[1];
    if (number === undefined) return "any";
    numbers.push(Number(number));
  }
  return numbers;
}

/**
 * Every ref a client that fetches sees, by name: review refs (`refs/reviews/*`) are the server's and stay out,
 * and each pull request whose head is here shows as refs/pull/<n>/head (GitHub's), which a proposal's head (refs/for) is fetched by, except one whose commits were
 * removed for good (let go of, packs/removal-ops.ts): its head is gone, and a client told it is here
 * would think it has it, so wouldn't send it, or would ask for it. `repoId`: this repository's.
 * A fork pull's head is here once it's stored (fork_pull_heads, forks-copy.ts), or kept as its fork
 * was deleted (`head_kept_at`, migrations/pulls 0014): GitHub keeps the ref too. `forks`: before
 * that too, while its head repository lends it, for upload-pack, whose fetch
 * of one borrows the head's packs (git-fetch.ts). Never for the clones' cover, which is of this
 * repository's own packs. A push is told of the refs alone (RefsSql.selectForPush). With `prefixes`, only refs under one of them (ls-refs' ref-prefix), each a
 * range of the names' index, and only the pull requests they can name (pullsNamed), so a narrow fetch reads only the refs it names. ref-prefix only ever
 * narrows what a client must be told, so past MAX_PREFIXES the advertisement is whole. `peel`: an
 * annotated tag's target too. `hideSaved`: saved work left out, for a reader it isn't shown to
 * (refs/saved-ops.ts).
 */
function selectAdvertised(
  sql: SqlStorage,
  repoId: number,
  prefixes: readonly string[] | undefined,
  peel: boolean,
  forks = false,
  hideSaved = false,
): Ref[] {
  const narrow =
    prefixes !== undefined &&
    prefixes.length > 0 &&
    prefixes.length <= MAX_PREFIXES;
  // Numbered, so each bound is bound once for both sides: ?1 the repository, then each prefix's two,
  // then the pull requests they name.
  const ranges = narrow
    ? prefixes.map(
        (_, i) =>
          `(name >= ?${String(2 * i + 2)} AND name < ?${String(2 * i + 3)})`,
      )
    : [];
  const within = narrow ? " AND (" + ranges.join(" OR ") + ")" : "";
  const bounds = narrow ? prefixes.flatMap((p) => [p, p + LAST]) : [];
  const named = narrow ? pullsNamed(prefixes) : "any";
  const which =
    named === "any"
      ? ""
      : ` AND number IN (SELECT value FROM json_each(?${String(bounds.length + 2)}))`;
  // Each side narrowed on its own, so the refs side keeps its index.
  const pulls =
    named !== "any" && named.length === 0
      ? ""
      : " UNION ALL SELECT name, oid, peeled FROM (SELECT 'refs/pull/' || number || '/head' AS name, " +
        "head_oid AS oid, NULL AS peeled FROM pulls WHERE (head_repo_id = ?1 OR head_kept_at IS NOT NULL OR EXISTS (" +
        "SELECT 1 FROM fork_pull_heads h WHERE h.number = pulls.number AND h.held_oid = pulls.head_oid)" +
        (forks ? " OR head_gone_at IS NULL" : "") +
        ") AND let_go_at IS NULL" +
        which +
        ") WHERE 1" +
        within;
  const rows = sql
    .exec<AdvertisedRow>(
      `SELECT name, oid, peeled FROM ${RefsSql.listed(hideSaved)} WHERE name NOT LIKE 'refs/reviews/%'` +
        within +
        pulls +
        " ORDER BY name",
      repoId,
      ...bounds,
      ...(pulls === "" || named === "any" ? [] : [JSON.stringify(named)]),
    )
    .toArray();
  return rows.map((r) =>
    peel && r.peeled !== null
      ? { name: r.name, oid: r.oid, peeled: r.peeled }
      : { name: r.name, oid: r.oid },
  );
}

/**
 * The fork pulls whose heads are among `oids`, one each (the oldest pull at it), while their head
 * repositories lend them: what a fetch of those wants borrows. At most `limit`.
 */
function selectForkHeads(
  sql: SqlStorage,
  repoId: number,
  oids: readonly string[],
  limit: number,
): { number: number; oid: string }[] {
  return sql
    .exec<{ number: number; oid: string }>(
      "SELECT MIN(number) AS number, head_oid AS oid FROM pulls WHERE head_repo_id != ? " +
        "AND head_gone_at IS NULL AND let_go_at IS NULL AND head_oid IN (SELECT value FROM json_each(?)) " +
        "GROUP BY head_oid ORDER BY head_oid LIMIT ?",
      repoId,
      JSON.stringify(oids),
      limit,
    )
    .toArray();
}

/**
 * Annotated tags (oid, peeled), for include-tag: the engine adds the ones a pack reaches. By their own
 * index, which SQLite passes over for the names' to have them in order: that reads every ref there is.
 * In no order: the engine sorts them where order matters (flight.rs key), so sorting here would only
 * cost a sort.
 */
function selectTags(sql: SqlStorage): { oid: string; peeled: string }[] {
  return sql
    .exec<{ oid: string; peeled: string }>(
      "SELECT oid, peeled FROM refs INDEXED BY refs_peeled WHERE peeled IS NOT NULL",
    )
    .toArray();
}

export { selectAdvertised, selectForkHeads, selectTags };

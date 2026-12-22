// The protection table: the protected patterns and their rules, in the order they were protected
// (their numbers, migration 3), which breaks ties between equally specific patterns.
import type { SqlStorage } from "@cloudflare/workers-types";
import migration0004 from "../../migrations/protection/0004-tables.sql";
import type { Migration } from "@githost/lib/migrate";
import { normalizePattern } from "../repo/patterns.ts";
import type * as Repo from "../repo/repo.ts";
import type * as Protection from "./protection.ts";
import { MIGRATED } from "./protection.ts";

const protectionMigrations: readonly Migration[] = [
  { aspect: "protection", version: 4, name: "tables", sql: migration0004 },
];

type ProtectionRow = {
  readonly pattern: string;
  readonly number: number;
  readonly rule: string | null;
  readonly updatedBy: number | null;
  readonly updatedAt: number | null;
};

function fromProtectionRow(r: ProtectionRow): Protection.Val {
  return r.rule === null
    ? {
        pattern: r.pattern,
        number: r.number,
        rule: MIGRATED,
        migrated: true,
        updatedBy: r.updatedBy,
        updatedAt: r.updatedAt,
      }
    : {
        pattern: r.pattern,
        number: r.number,
        // Written only by putRule, from a typed Rule.
        rule: JSON.parse(r.rule) as Protection.Rule,
        migrated: false,
        updatedBy: r.updatedBy,
        updatedAt: r.updatedAt,
      };
}

/** Every protected pattern with its rule, in protected order. At most MAX_RULES rows. */
function listRules(sql: SqlStorage): Protection.Val[] {
  return sql
    .exec<ProtectionRow>(
      "SELECT pattern, number, rule, updated_by AS updatedBy, updated_at AS updatedAt FROM protection ORDER BY number",
    )
    .toArray()
    .map(fromProtectionRow);
}

/** The rule written for exactly `pattern` (normalized), or undefined when it isn't protected. */
function selectRule(
  sql: SqlStorage,
  pattern: string,
): Protection.Val | undefined {
  return sql
    .exec<ProtectionRow>(
      "SELECT pattern, number, rule, updated_by AS updatedBy, updated_at AS updatedAt FROM protection WHERE pattern = ?",
      normalizePattern(pattern),
    )
    .toArray()
    .map(fromProtectionRow)[0];
}

/** The id GitHub's webhook gives a rule: its row's, kept across edits. */
function selectRuleId(sql: SqlStorage, pattern: string): number | undefined {
  return sql
    .exec<{ id: number }>(
      "SELECT rowid AS id FROM protection WHERE pattern = ?",
      normalizePattern(pattern),
    )
    .toArray()[0]?.id;
}

/** Every protected pattern (at most MAX_RULES). */
const patterns = (sql: SqlStorage): string[] =>
  sql
    .exec<{ pattern: string }>("SELECT pattern FROM protection ORDER BY number")
    .toArray()
    .map((r) => r.pattern);

/** How many patterns are protected. */
function countRules(sql: SqlStorage): number {
  return sql.exec<{ n: number }>("SELECT COUNT(*) AS n FROM protection").one()
    .n;
}

/** Protect `pattern` with `rule` (null: the migrated rule), keeping its place if already protected. */
function putRule(
  sql: SqlStorage,
  pattern: string,
  rule: Protection.Rule | null,
  by: Repo.AccountId | null,
  now: number,
  number?: number,
): void {
  // A new pattern takes the next number, or `number` when it's a rule moved from another pattern;
  // one already protected keeps its own, and its id.
  sql.exec(
    "INSERT INTO protection (pattern, rule, updated_by, updated_at, number) " +
      "VALUES (?, ?, ?, ?, COALESCE(?, (SELECT next FROM protection_numbers))) " +
      "ON CONFLICT (pattern) DO UPDATE SET rule = excluded.rule, updated_by = excluded.updated_by, updated_at = excluded.updated_at",
    normalizePattern(pattern),
    rule === null ? null : JSON.stringify(rule),
    by,
    now,
    number ?? null,
  );
  sql.exec(
    "UPDATE protection_numbers SET next = (SELECT MAX(number) FROM protection) + 1 " +
      "WHERE next <= (SELECT MAX(number) FROM protection)",
  );
}

/** Unprotect `pattern`. */
function deleteRule(sql: SqlStorage, pattern: string): void {
  sql.exec(
    "DELETE FROM protection WHERE pattern = ?",
    normalizePattern(pattern),
  );
}

/**
 * Nobody skips a rule by name any more: the repository changed hands, and its accounts and teams were
 * the last owner's (a team's id is its owner's numbering, so it would name another team at the new one).
 * At most MAX_RULES rows; each change is audited by the table's triggers.
 */
function dropBypass(sql: SqlStorage, now: number): void {
  sql.exec(
    "UPDATE protection SET rule = json_set(rule, '$.bypass', json('[]'), '$.bypassTeams', json('[]')), updated_at = ? " +
      "WHERE rule IS NOT NULL AND (json_array_length(rule, '$.bypass') > 0 OR json_array_length(rule, '$.bypassTeams') > 0)",
    now,
  );
}

/** How many rules let someone skip them by name: what dropBypass would change. */
function countBypass(sql: SqlStorage): number {
  return sql
    .exec<{ n: number }>(
      "SELECT count(*) AS n FROM protection WHERE rule IS NOT NULL AND (json_array_length(rule, '$.bypass') > 0 OR json_array_length(rule, '$.bypassTeams') > 0)",
    )
    .one().n;
}

export type { ProtectionRow as Row };
export {
  protectionMigrations as migrations,
  listRules as list,
  selectRule as select,
  selectRuleId as idOf,
  countRules as count,
  patterns,
  putRule as put,
  deleteRule as remove,
  dropBypass,
  countBypass,
};

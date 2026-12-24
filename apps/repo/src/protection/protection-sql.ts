// The protection table: the protected patterns and their rules, in the order they were protected
// (their numbers, migration 3), which breaks ties between equally specific patterns.
import type { SqlStorage } from "@cloudflare/workers-types";
import migration0004 from "../../migrations/protection/0004-tables.sql";
import migration0005 from "../../migrations/protection/0005-created.sql";
import type { Migration } from "@githost/lib/migrate";
import { normalizePattern } from "../repo/patterns.ts";
import type * as Repo from "../repo/repo.ts";
import type * as Protection from "./protection.ts";
import { MIGRATED } from "./protection.ts";

const protectionMigrations: readonly Migration[] = [
  { aspect: "protection", version: 4, name: "tables", sql: migration0004 },
  { aspect: "protection", version: 5, name: "created", sql: migration0005 },
];

type ProtectionRow = {
  readonly pattern: string;
  readonly number: number;
  readonly rule: string | null;
  readonly updatedBy: number | null;
  readonly updatedAt: number | null;
  readonly createdAt: number | null;
  /** The rule's own `off`, as JSON; null for one that's on, or was written before rules could be off. */
  readonly off: string | null;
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
        createdAt: r.createdAt,
      }
    : {
        pattern: r.pattern,
        number: r.number,
        // Written only by putRule, from a typed Rule; one written before rules had one of these parts leaves it out.
        rule: {
          checksOnCreate: false,
          exclude: [],
          name: null,
          ...(JSON.parse(r.rule) as Omit<
            Protection.Rule,
            "off" | "checksOnCreate" | "exclude" | "name"
          >),
          off: r.off === null ? null : (JSON.parse(r.off) as Protection.Off),
        },
        migrated: false,
        updatedBy: r.updatedBy,
        updatedAt: r.updatedAt,
        createdAt: r.createdAt,
      };
}

/**
 * Every rule, on or off, in protected order: for pages and answers that show rules. Whatever applies
 * them reads `applied`. At most MAX_RULES rows.
 */
function listRules(sql: SqlStorage): Protection.Val[] {
  return sql
    .exec<ProtectionRow>(
      "SELECT pattern, number, rule, updated_by AS updatedBy, updated_at AS updatedAt, created_at AS createdAt, json_extract(rule, '$.off') AS off FROM protection ORDER BY number",
    )
    .toArray()
    .map(fromProtectionRow);
}

/** The rules that apply, those that are on, in protected order: what a push, a merge or a run is held to. */
const appliedRules = (sql: SqlStorage): Protection.Val[] =>
  listRules(sql).filter((v) => v.rule.off === null);

/** The rule written for exactly `pattern` (normalized), or undefined when it isn't protected. */
function selectRule(
  sql: SqlStorage,
  pattern: string,
): Protection.Val | undefined {
  return sql
    .exec<ProtectionRow>(
      "SELECT pattern, number, rule, updated_by AS updatedBy, updated_at AS updatedAt, created_at AS createdAt, json_extract(rule, '$.off') AS off FROM protection WHERE pattern = ?",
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

/** Every pattern with a rule that's on (at most MAX_RULES). */
const patterns = (sql: SqlStorage): string[] =>
  appliedRules(sql).map((v) => v.pattern);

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
  moved?: Pick<Protection.Val, "number" | "createdAt" | "updatedAt">,
): void {
  // A new pattern takes the next number and is made now, or keeps both when it's a rule moved from another
  // pattern; one already protected keeps its own.
  sql.exec(
    "INSERT INTO protection (pattern, rule, updated_by, updated_at, created_at, number) " +
      "VALUES (?, ?, ?, ?, ?, COALESCE(?, (SELECT next FROM protection_numbers))) " +
      "ON CONFLICT (pattern) DO UPDATE SET rule = excluded.rule, updated_by = excluded.updated_by, updated_at = excluded.updated_at",
    normalizePattern(pattern),
    rule === null ? null : JSON.stringify(rule),
    by,
    now,
    moved === undefined ? now : (moved.createdAt ?? moved.updatedAt),
    moved?.number ?? null,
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
  appliedRules as applied,
  selectRule as select,
  selectRuleId as idOf,
  countRules as count,
  patterns,
  putRule as put,
  deleteRule as remove,
  dropBypass,
  countBypass,
};

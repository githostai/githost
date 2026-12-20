// Who writes the Repo object's `packs` table. Each object keeps its list of packs in memory
// (PacksSql.selectPacks) until something writes the table, and grants are made from that list, so a
// writer that didn't forget it would hand out a grant from packs that are gone, or miss one that's
// listed. check.ts holds the tree to two rules:
// - a statement that names `packs` as the table it writes is in packs-sql.ts, inside writePacks;
// - a statement that writes a table by a computed name (`${…}`) is in a file that forgets the list
//   (PacksSql.forgetPacks) or is named below, with why it never writes packs.
import type { SourceFile } from "./directory-writers.ts";

/** The one module that writes packs by name, and the call each of its writes goes through. */
const OWNER = "apps/repo/src/packs/packs-sql.ts";
const THROUGH = /writePacks\(\s*sql,/g;

/** The Repo Worker's own sources: what runs in the object that keeps the list. */
const REPO_SOURCE = /^apps\/repo\/src\//;

/**
 * A statement that writes `packs` itself, not pack_live or any other table that starts so, including a
 * table put in its place by a rename.
 */
const WRITES_PACKS =
  /\b(?:INSERT(?:\s+OR\s+\w+)?\s+INTO|REPLACE\s+INTO|UPDATE|DELETE\s+FROM|DROP\s+TABLE(?:\s+IF\s+EXISTS)?|ALTER\s+TABLE|RENAME\s+TO)\s+["'`]?packs\b(?!_)/g;

/** A statement that writes a table whose name is computed, or renames a table to one. */
const WRITES_COMPUTED =
  /\b(?:INSERT(?:\s+OR\s+\w+)?\s+INTO|REPLACE\s+INTO|UPDATE|DELETE\s+FROM|DROP\s+TABLE(?:\s+IF\s+EXISTS)?|ALTER\s+TABLE|RENAME\s+TO)\s+\$\{/;

/** Files that write tables by a computed name and never packs, with why. */
export const NEVER_PACKS: Readonly<Record<string, string>> = {
  "apps/repo/src/export/export-sql.ts":
    "it writes only an export's snapshot tables (saved(t)), never a live table",
  "apps/repo/src/projects/projects-export-sql.ts":
    "it writes only the project export's own link tables",
  "apps/repo/src/projects/projects-restore-sql.ts":
    "it runs in a Project's object, which has no packs, and drops only its own staging tables",
};

/** How far before a write its writePacks call may start: a statement's text and its arguments. */
const REACH = 400;

/** Each way the tree writes packs without forgetting the list, as a line for the check's failure. */
export function packWriterProblems(files: readonly SourceFile[]): string[] {
  const problems: string[] = [];
  for (const { path, text } of files) {
    if (!REPO_SOURCE.test(path)) continue;
    for (const m of text.matchAll(WRITES_PACKS)) {
      const at = m.index;
      if (path !== OWNER) {
        problems.push(`${path}: writes packs outside ${OWNER}: ${m[0]}`);
        continue;
      }
      const before = text.slice(Math.max(0, at - REACH), at);
      const call = [...before.matchAll(THROUGH)].at(-1)?.index;
      if (call === undefined || before.slice(call).includes("sql.exec("))
        problems.push(`${path}: writes packs without writePacks: ${m[0]}`);
    }
    if (
      WRITES_COMPUTED.test(text) &&
      !text.includes("forgetPacks(") &&
      NEVER_PACKS[path] === undefined
    )
      problems.push(
        `${path}: writes a table by a computed name, and neither forgets the pack list (PacksSql.forgetPacks) nor is in NEVER_PACKS`,
      );
  }
  return problems;
}

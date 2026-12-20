// `pnpm backup compare` on the round trip's own two backups (round-trip.ts): the seeded instance's, and
// one of the empty instance it was restored onto. It must find nothing the restore lost, and name
// what a copy of the second that was made to lose something has lost: a comparison that never fails
// says nothing when it passes.
import { createHash } from "node:crypto";
import { cpSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { compareBackups } from "../../scripts/backup-compare.ts";
import { backupAll, type Client } from "../../scripts/backup.ts";

/**
 * What a restore doesn't bring back yet, each with the issue it's on. A line goes when that's done.
 */
const KNOWN = [
  // #197: a deleted repository restored says it was last updated at the restore.
  /^[^ ]+: repo: updated_at differs in 1 of 1 rows$/,
];

/** The repository whose rows are tampered with. */
const IN = "uporg/upa-whole";

interface Entry {
  rows: number;
  sha256: string;
}

/** An export at `dir`, made to lose things and still say it's whole: what it lists is what it has. */
function tampering(dir: string): {
  /** `table`'s rows as `to` gives them, each its columns by name. */
  rewrite: (
    table: string,
    to: (rows: Record<string, unknown>[]) => Record<string, unknown>[],
  ) => void;
  leaveOut: (table: string) => void;
} {
  const path = (table: string): string => join(dir, "tables", `${table}.jsonl`);
  const edit = <T>(name: string, change: (v: T) => void): void => {
    const file = join(dir, name);
    const v = JSON.parse(readFileSync(file, "utf8")) as T;
    change(v);
    writeFileSync(file, JSON.stringify(v));
  };
  return {
    rewrite(table, to) {
      const [head = "", ...lines] = readFileSync(path(table), "utf8")
        .split("\n")
        .filter((l) => l !== "");
      const { columns } = JSON.parse(head) as { columns: string[] };
      const rows = to(
        lines.map(
          (l) =>
            Object.fromEntries(
              (JSON.parse(l) as unknown[]).map((v, i) => [columns[i], v]),
            ) as Record<string, unknown>,
        ),
      );
      const text = [
        head,
        ...rows.map((r) => JSON.stringify(columns.map((c) => r[c]))),
      ]
        .map((l) => `${l}\n`)
        .join("");
      writeFileSync(path(table), text);
      edit<{ tables: Record<string, Entry> }>("contents.json", (c) => {
        c.tables[table] = {
          rows: rows.length,
          sha256: createHash("sha256").update(text).digest("hex"),
        };
      });
    },
    leaveOut(table) {
      rmSync(path(table));
      edit<{ tables: Record<string, Entry> }>("contents.json", (c) => {
        delete c.tables[table];
      });
    },
  };
}

/**
 * What the comparison of `all` with a backup of `there` finds that it shouldn't, and what it misses.
 * `expected` are the differences the round trip means there to be.
 */
export async function comparedWhole(
  there: Client,
  all: string,
  work: string,
  expected: readonly string[],
): Promise<string[]> {
  const copy = join(work, "backup-there");
  const b = await backupAll(there, copy);
  const problems = b.failed.map(
    (f) => `compare: backing up the copy, ${f.repo ?? f.project} failed`,
  );
  const found = await compareBackups(all, copy);
  process.stderr.write(
    `[compare] ${String(found.repositories)} repositories, ${String(found.rows)} rows; not compared:\n${found.notCompared.map((l) => `  ${l}\n`).join("")}`,
  );
  if (found.rows === 0) problems.push("compare: it compared no rows");
  problems.push(
    ...found.differs
      .filter((d) => !expected.includes(d) && !KNOWN.some((re) => re.test(d)))
      .map((d) => `compare: ${d}`),
    ...expected
      .filter((d) => !found.differs.includes(d))
      .map((d) => `compare: it didn't say ${d}`),
  );

  const lossy = join(work, "backup-lossy");
  cpSync(copy, lossy, { recursive: true });
  const { rewrite, leaveOut } = tampering(join(lossy, ...IN.split("/")));
  let issues = 0;
  let labels = 0;
  rewrite("issues", (rows) => {
    issues = rows.length;
    return rows.map((r, i) => (i === 0 ? { ...r, title: "Not its title" } : r));
  });
  rewrite("labels", (rows) => {
    labels = rows.length;
    return rows.slice(1);
  });
  leaveOut("milestones");
  const now = (await compareBackups(all, lossy)).differs.filter(
    (d) => !found.differs.includes(d),
  );
  for (const want of [
    `${IN}: issues: title differs in 1 of ${String(issues)} rows`,
    `${IN}: labels: 1 of ${String(labels)} rows aren't there`,
  ])
    if (!now.includes(want))
      problems.push(
        `compare: it didn't say "${want}" of a copy made so, but ${JSON.stringify(now)}`,
      );
  if (!now.some((d) => d.startsWith(`${IN}: milestones: `)))
    problems.push(
      `compare: it didn't say a left-out table is gone, but ${JSON.stringify(now)}`,
    );
  rmSync(lossy, { recursive: true, force: true });
  return problems;
}

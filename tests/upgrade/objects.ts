// Durable Objects as the upgrade test finds them on disk: the migrations each has recorded, and its tables
// and columns.
//
// An object the seed makes is as new as the version that made it. On an instance in use most are older:
// they ran migrations since folded into one `tables` file, and hold records of numbers that were later
// free to be used again. Such an object skipped a migration of deploy 42 whose number it had recorded, and
// every read of its sessions failed on the missing column, while each object of the test's was whole.
import { basename, dirname } from "node:path";
import { DatabaseSync } from "node:sqlite";
import recorded from "./recorded.json" with { type: "json" };
import { files } from "./settled.ts";

/**
 * By class, every migration an object of a long-lived instance has recorded, under the name it had when it
 * ran: `{ [aspect]: { [version]: name } }`. Read from githost.ai's objects.
 */
const RECORDED: Readonly<
  Record<string, Readonly<Record<string, Readonly<Record<string, string>>>>>
> = recorded;

/** Each object in `state`, by its file: its class and its database. */
function each<T>(
  state: string,
  read: (db: DatabaseSync, name: string, file: string) => T,
  readOnly = true,
): T[] {
  return files(state)
    .filter((file) => file.includes("/do/"))
    .map((file) => {
      const db = new DatabaseSync(file, { readOnly, timeout: 10_000 });
      try {
        // Its folder is `<Worker>-<class>`.
        const name = basename(dirname(file)).split("-").at(-1) ?? "";
        return read(db, name, file);
      } finally {
        db.close();
      }
    });
}

const RECORDS = "_migrations";
function namesOf(db: DatabaseSync): Map<string, string> {
  const has = db
    .prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?")
    .get(RECORDS);
  return new Map(
    has === undefined
      ? []
      : db
          .prepare(`SELECT aspect, version, name FROM ${RECORDS}`)
          .all()
          .map((r) => [
            `${String(r["aspect"])}/${String(r["version"])}`,
            String(r["name"]),
          ]),
  );
}

/**
 * Give each object in `state`, which nothing serves, the records of one that has lived since the first
 * version: what a fold made in one step goes under the names it was made in, and what's in no version now
 * is recorded still. Its tables are as they were, since an older object has the same ones. How many took it.
 */
export function age(state: string): number {
  return each(
    state,
    (db, name) => {
      const older = RECORDED[name];
      const has = namesOf(db);
      if (older === undefined || has.size === 0) return 0;
      const put = db.prepare(
        `INSERT INTO ${RECORDS} (aspect, version, name, at) VALUES (?, ?, ?, 0) ON CONFLICT (aspect, version) DO UPDATE SET name = excluded.name`,
      );
      let changed = 0;
      for (const [aspect, versions] of Object.entries(older))
        for (const [version, was] of Object.entries(versions)) {
          const now = has.get(`${aspect}/${version}`);
          if (now !== undefined && now !== "tables") continue;
          put.run(aspect, Number(version), was);
          changed++;
        }
      return changed > 0 ? 1 : 0;
    },
    false,
  ).reduce<number>((a, b) => a + b, 0);
}

/** An object's tables, each its columns as they're declared, and what migrations it has recorded. */
interface Shape {
  readonly name: string;
  readonly file: string;
  readonly records: ReadonlySet<string>;
  readonly tables: ReadonlyMap<string, ReadonlyMap<string, string>>;
}

export function shapes(state: string): Shape[] {
  return each(state, (db, name, file) => ({
    name,
    file,
    records: new Set(namesOf(db).keys()),
    tables: new Map(
      db
        .prepare(
          "SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' AND name NOT LIKE '\\_cf\\_%' ESCAPE '\\'",
        )
        .all()
        .map((t) => [
          String(t["name"]),
          new Map(
            db
              .prepare(
                'SELECT name, type, "notnull" AS required, dflt_value AS preset, pk FROM pragma_table_info(?)',
              )
              .all(String(t["name"]))
              .map((c) => [
                String(c["name"]),
                `${String(c["type"])}${c["required"] === 1 ? " NOT NULL" : ""}${c["preset"] === null ? "" : ` DEFAULT ${String(c["preset"])}`}${Number(c["pk"]) > 0 ? ` key ${String(c["pk"])}` : ""}`,
              ]),
          ),
        ]),
    ),
  })).filter((s) => s.records.size > 0);
}

/**
 * How the objects of an upgraded instance, `now`, differ from new ones of the same class: each difference
 * once, with how many objects have it. One nothing has asked for since the upgrade is as it was, so it's
 * counted in `asleep` instead: it has recorded nothing since `before`.
 */
export function differing(
  before: readonly Shape[],
  now: readonly Shape[],
  fresh: readonly Shape[],
): { problems: string[]; compared: Map<string, number>; asleep: number } {
  const model = new Map(fresh.map((s) => [s.name, s]));
  const was = new Map(before.map((s) => [s.file, s]));
  const found = new Map<string, number>();
  const compared = new Map<string, number>();
  let asleep = 0;
  for (const s of now) {
    const say = (what: string): void => {
      const line = `${s.name}: ${what}`;
      found.set(line, (found.get(line) ?? 0) + 1);
    };
    const like = model.get(s.name);
    if (like === undefined) {
      say("no new object of its class to compare with");
      continue;
    }
    const due = [...like.records].filter((r) => !s.records.has(r));
    const ran = s.records.size > (was.get(s.file)?.records.size ?? 0);
    if (due.length > 0 && !ran) {
      asleep++;
      continue;
    }
    compared.set(s.name, (compared.get(s.name) ?? 0) + 1);
    if (due.length > 0) say(`never ran ${due.join(", ")}`);
    for (const [table, columns] of like.tables) {
      const its = s.tables.get(table);
      if (its === undefined) {
        say(`has no table ${table}`);
        continue;
      }
      for (const [column, declared] of columns) {
        const has = its.get(column);
        if (has === undefined) say(`${table} has no column ${column}`);
        else if (has !== declared)
          say(`${table}.${column} is ${has}, not ${declared}`);
      }
      for (const column of its.keys())
        if (!columns.has(column))
          say(`${table} still has a column ${column}, which a new one hasn't`);
    }
    for (const table of s.tables.keys())
      if (!like.tables.has(table))
        say(`still has a table ${table}, which a new one hasn't`);
  }
  return {
    problems: [...found].map(([line, n]) => `${line} (${String(n)} objects)`),
    compared,
    asleep,
  };
}

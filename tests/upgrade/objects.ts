// Durable Objects and D1 databases as the upgrade test finds them on disk: the migrations each has recorded,
// and its tables and columns.
import { basename, dirname } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { files } from "./settled.ts";

/** A D1 database, or the Durable Object class whose objects a file is one of. */
function kindOf(file: string): string {
  // An object's folder is `<Worker>-<class>`; a D1 database's file is named for its id, the same on every instance.
  return file.includes("/do/")
    ? (basename(dirname(file)).split("-").at(-1) ?? "")
    : `D1 ${basename(file, ".sqlite").slice(0, 8)}`;
}

/** Each object and D1 database in `state`, by its file: its kind and its database. */
function each<T>(
  state: string,
  read: (db: DatabaseSync, name: string, file: string) => T,
): T[] {
  return files(state)
    .filter((file) => file.includes("/do/") || file.includes("/d1/"))
    .map((file) => {
      const db = new DatabaseSync(file, { readOnly: true, timeout: 10_000 });
      try {
        return read(db, kindOf(file), file);
      } finally {
        db.close();
      }
    });
}

const RECORDS = "_migrations";
const D1_RECORDS = "d1_migrations";
const has = (db: DatabaseSync, table: string): boolean =>
  db
    .prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?")
    .get(table) !== undefined;
function namesOf(db: DatabaseSync): Map<string, string> {
  if (has(db, D1_RECORDS))
    return new Map(
      db
        .prepare(`SELECT name FROM ${D1_RECORDS}`)
        .all()
        .map((r) => [String(r["name"]), String(r["name"])]),
    );
  return new Map(
    !has(db, RECORDS)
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

/** An object's or a D1 database's tables, each its columns as they're declared, and what migrations it has recorded. */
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
 * counted in `asleep` instead, by its kind: it has recorded nothing since `before`. A kind with no object
 * compared at all is a difference too, since a fault in it would go unseen.
 */
export function differing(
  before: readonly Shape[],
  now: readonly Shape[],
  fresh: readonly Shape[],
): {
  problems: string[];
  compared: Map<string, number>;
  asleep: Map<string, number>;
} {
  // One class can hold objects that build different aspects (a keys object that only ever held codespaces'
  // secrets has none of the keys' tables), so the model is a new object of the class with the same aspects,
  // or failing that the one with fewest besides.
  const aspects = (s: Shape): Set<string> =>
    new Set([...s.records].map((r) => r.slice(0, r.lastIndexOf("/"))));
  // An aspect no new object of the class has is one the code no longer lists, and its record is left behind.
  const modelOf = (s: Shape): Shape | undefined => {
    const like = fresh
      .filter((f) => f.name === s.name)
      .map((f) => ({ f, has: aspects(f) }));
    const listed = new Set(like.flatMap(({ has }) => [...has]));
    const its = [...aspects(s)].filter((a) => listed.has(a));
    return like
      .filter(({ has }) => its.every((a) => has.has(a)))
      .sort((a, b) => a.has.size - b.has.size)[0]?.f;
  };
  const was = new Map(before.map((s) => [s.file, s]));
  const found = new Map<string, number>();
  const compared = new Map<string, number>();
  const asleep = new Map<string, number>();
  for (const s of now) {
    const say = (what: string): void => {
      const line = `${s.name}: ${what}`;
      found.set(line, (found.get(line) ?? 0) + 1);
    };
    const like = modelOf(s);
    if (like === undefined) {
      say("no new object of its class with the same aspects to compare with");
      continue;
    }
    const due = [...like.records].filter((r) => !s.records.has(r));
    const ran = s.records.size > (was.get(s.file)?.records.size ?? 0);
    if (due.length > 0 && !ran) {
      asleep.set(s.name, (asleep.get(s.name) ?? 0) + 1);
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
  const unseen = [
    ...new Set([...before, ...now, ...fresh].map((s) => s.name)),
  ].filter((name) => !compared.has(name));
  return {
    problems: [
      ...[...found].map(([line, n]) => `${line} (${String(n)} objects)`),
      ...unseen.map(
        (name) =>
          `${name}: none was compared, so a fault in one would go unseen`,
      ),
    ],
    compared,
    asleep,
  };
}

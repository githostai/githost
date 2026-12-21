// Whether what a restore put back says what its backup did (backup-compare.ts): every row of the
// backup's is in the copy's with the same values. Ids are each instance's own, so a repository's rows
// have theirs as the restore itself rewrites them (restore-remap.ts), with each side's accounts known by
// login and then numbered alike; a Project's and a status's say the login or the name beside each id.
//
// It names tables and columns, never a value: a backup is other people's private data.
import { existsSync, readFileSync } from "node:fs";
import { registerHooks } from "node:module";
import { join } from "node:path";

// The restore's module reaches repo's migrations through its imports, which only a Worker's bundler
// reads; nothing here runs one.
registerHooks({
  load: (url, context, next) =>
    url.endsWith(".sql")
      ? {
          format: "module",
          source: 'export default "";',
          shortCircuit: true,
        }
      : next(url, context),
});
/** What's used of the restore's module: its own types are the Workers runtime's, which scripts' aren't. */
interface Remapping {
  readonly GHOST_ID: number;
  readonly remapRow: (
    r: {
      readonly account: (id: number) => number;
      readonly sourceRepo: number;
      readonly targetRepo: number;
    },
    table: string,
    columns: readonly string[],
    ids: Readonly<Record<string, IdKind>>,
    row: readonly unknown[],
  ) => unknown[] | undefined;
}
/** What kind of id a column holds (apps/repo/src/export/export.ts). */
type IdKind = "account" | "repo" | "network";
const { GHOST_ID, remapRow } = (await import(
  new URL("../apps/repo/src/export/restore-remap.ts", import.meta.url).href
)) as Remapping;

/** Tables not compared row by row, each with why. */
const NOT_BY_ROW: Readonly<Record<string, string>> = {
  people: "the export's own list of who its rows name",
  sqlite_sequence: "counters, which only climb",
  packs: "an instance repacks its own; git's check covers what they hold",
  auto_merge: "a restore leaves these for someone to ask for again",
};
/** Columns a restored row has its own value in, by table. */
const ITS_OWN: Readonly<Record<string, ReadonlySet<string>>> = {
  // The copy's own place and visibility: a restored repository is private until it's published.
  repo: new Set([
    "repo_id",
    "owner_id",
    "tenant_id",
    "name",
    "visibility",
    "epoch",
    "state",
    // Its wiki's repository and its parent's, by their ids here, and when the wiki last heard of it.
    "wiki_of",
    "wiki_id",
    "wiki_synced",
    // How often its row has changed here, and the bytes pushed here: a restore's own count from nothing.
    "version",
    "pushed_bytes",
  ]),
  // How often a pull request's row has changed here: reading it stores what it computes, which counts.
  pulls: new Set(["version"]),
  // The repositories a status names, by their ids here: whether each is shown is the round trip's to read.
  said: new Set(["names"]),
  // Whose storage an outsider's image counts against stays behind: restored, it's the repository's own.
  images: new Set(["payer_id"]),
  // A segment's key starts with its repository's id.
  event_segments: new Set(["key"]),
};

type Row = Readonly<Record<string, unknown>>;
interface Table {
  readonly name: string;
  readonly columns: readonly string[];
  readonly ids: Readonly<Record<string, IdKind>>;
  readonly unknown?: true;
}
interface Export {
  readonly repo: number;
  readonly tables: readonly Table[];
  /** Each account its rows name: its login, or undefined where the directory had none. */
  readonly people: ReadonlyMap<number, string>;
  rows(table: string): { columns: readonly string[]; rows: unknown[][] };
}

/** A table of the export in `dir`; with no columns where it has none. */
function tableAt(
  dir: string,
  table: string,
): { columns: readonly string[]; rows: unknown[][] } {
  const file = join(dir, "tables", `${table}.jsonl`);
  if (!existsSync(file)) return { columns: [], rows: [] };
  const [head, ...lines] = readFileSync(file, "utf8")
    .split("\n")
    .filter((l) => l !== "");
  const { columns } = JSON.parse(head ?? '{"columns":[]}') as {
    columns: string[];
  };
  return { columns, rows: lines.map((l) => JSON.parse(l) as unknown[]) };
}

function exportAt(dir: string): Export {
  const m = JSON.parse(readFileSync(join(dir, "manifest.json"), "utf8")) as {
    repo: { id: number };
    tables: Table[];
  };
  const rows = (
    table: string,
  ): { columns: readonly string[]; rows: unknown[][] } => tableAt(dir, table);
  const named = rows("people");
  const id = named.columns.indexOf("id");
  const login = named.columns.indexOf("login");
  return {
    repo: m.repo.id,
    tables: m.tables,
    people: new Map(
      named.rows.flatMap((r): [number, string][] =>
        typeof r[login] === "string"
          ? [[Number(r[id]), r[login].toLowerCase()]]
          : [],
      ),
    ),
    rows,
  };
}

/** The repository both sides' rows are read as. */
const HERE = 1;

/** A row of the backup as a restore puts it in, or undefined for one it doesn't (restore-sql.ts adjust). */
function restored(table: string, row: Row): Row | undefined {
  const { status } = row;
  const unfinished = typeof status === "string" && status !== "completed";
  if (table === "release_assets" && row["state"] === "uploading")
    return undefined;
  if (table === "event_segment_people" && row["account_id"] === GHOST_ID)
    return undefined;
  if (
    unfinished &&
    (table === "ci_runs" || (table === "ci_checks" && row["kind"] === "job"))
  )
    return { ...row, status: "completed", conclusion: "cancelled" };
  return row;
}

/** The first columns that tell `rows` apart, by which a changed row is matched with what it was. */
function keyOf(columns: readonly string[], rows: readonly Row[]): string[] {
  for (let n = 1; n <= columns.length; n++) {
    const key = columns.slice(0, n);
    const seen = new Set(rows.map((r) => JSON.stringify(key.map((c) => r[c]))));
    if (seen.size === rows.length) return key;
  }
  return [...columns];
}

/**
 * Each row of `want` looked for in `have`, by `columns`: how many aren't there, and for one that is
 * there with other values, in which columns.
 */
function lookFor(
  table: string,
  columns: readonly string[],
  want: readonly Row[],
  have: readonly Row[],
): string[] {
  const text = (r: Row): string => JSON.stringify(columns.map((c) => r[c]));
  const left = new Map<string, number>();
  for (const r of have) left.set(text(r), (left.get(text(r)) ?? 0) + 1);
  const missing = want.filter((r) => {
    const n = left.get(text(r)) ?? 0;
    left.set(text(r), n - 1);
    return n <= 0;
  });
  if (missing.length === 0) return [];
  const key = keyOf(columns, want);
  const at = (r: Row): string => JSON.stringify(key.map((c) => r[c]));
  const byKey = new Map(have.map((r) => [at(r), r]));
  const changed = new Map<string, number>();
  let absent = 0;
  for (const r of missing) {
    const now = byKey.get(at(r));
    if (now === undefined) absent++;
    else
      for (const c of columns)
        if (JSON.stringify(r[c]) !== JSON.stringify(now[c]))
          changed.set(c, (changed.get(c) ?? 0) + 1);
  }
  const of = `of ${String(want.length)} rows`;
  return [
    ...(absent > 0 ? [`${table}: ${String(absent)} ${of} aren't there`] : []),
    ...[...changed].map(
      ([c, n]) => `${table}: ${c} differs in ${String(n)} ${of}`,
    ),
  ];
}

interface Rows {
  /** The backup's rows looked for. */
  readonly compared: number;
  /** The rows of tables not compared by row, or whose table githost doesn't know. */
  readonly skipped: Readonly<Record<string, number>>;
  readonly differs: readonly string[];
}

/** Every row of `here`'s export looked for in `there`'s; `gone` are accounts a restore leaves out. */
function compareRows(
  here: string,
  there: string,
  gone: (login: string) => boolean,
): Rows {
  const was = exportAt(here);
  const is = exportAt(there);
  // Each account by its login, under one number on both sides; no one for one that doesn't come back.
  const numbers = new Map<string, number>();
  const numbered = (people: ReadonlyMap<number, string>) => (id: number) => {
    const login = people.get(id);
    if (login === undefined || gone(login)) return GHOST_ID;
    const n = numbers.get(login) ?? numbers.size + 1;
    numbers.set(login, n);
    return n;
  };
  const back = new Set(is.people.values());
  const toHere = numbered(
    new Map([...was.people].filter(([, login]) => back.has(login))),
  );
  const toThere = numbered(is.people);
  const differs: string[] = [];
  const skipped: Record<string, number> = {};
  let compared = 0;
  const lost = [...new Set(was.people.values())].filter(
    (l) => !back.has(l) && !gone(l),
  ).length;
  if (lost > 0)
    differs.push(
      `${String(lost)} accounts its rows name aren't named in the copy's`,
    );
  for (const t of was.tables) {
    const { columns, rows } = was.rows(t.name);
    if (rows.length === 0) continue;
    if (t.unknown === true || t.name in NOT_BY_ROW) {
      skipped[t.name] = rows.length;
      continue;
    }
    const got = is.rows(t.name);
    const own = ITS_OWN[t.name];
    const compare = columns.filter(
      (c) => got.columns.includes(c) && own?.has(c) !== true,
    );
    const dropped = columns.filter((c) => !got.columns.includes(c));
    if (got.columns.length > 0 && dropped.length > 0)
      differs.push(`${t.name}: the copy has no ${dropped.join(", ")}`);
    const read = (
      cols: readonly string[],
      row: readonly unknown[],
      account: (id: number) => number,
      sourceRepo: number,
    ): unknown[] | undefined =>
      remapRow(
        { account, sourceRepo, targetRepo: HERE },
        t.name,
        cols,
        t.ids,
        row,
      );
    const named = (cols: readonly string[], row: readonly unknown[]): Row =>
      Object.fromEntries(cols.map((c, i) => [c, row[i]]));
    // The copy's rows went through the restore once and go through it here again, to number them as
    // the backup's are: so the backup's go through it twice too, and what it changes, it changes alike.
    const want = rows.flatMap((row) => {
      const once = read(columns, row, toHere, was.repo);
      const twice =
        once === undefined ? undefined : read(columns, once, (id) => id, HERE);
      const r =
        twice === undefined
          ? undefined
          : restored(t.name, named(columns, twice));
      return r === undefined ? [] : [r];
    });
    const have = got.rows.flatMap((row) => {
      const r = read(got.columns, row, toThere, is.repo);
      return r === undefined ? [] : [named(got.columns, r)];
    });
    compared += want.length;
    differs.push(...lookFor(t.name, compare, want, have));
  }
  return { compared, skipped, differs };
}

/** Keys whose number is an id, with what it's the id of said beside it. */
const IDS: ReadonlySet<string> = new Set([
  "id",
  "repoId",
  "account_id",
  "by_id",
  "owner_id",
]);

/** `v` with its keys in order and without the ids each instance gives its own. */
function said(v: unknown): unknown {
  if (Array.isArray(v)) return v.map((x: unknown) => said(x));
  if (typeof v !== "object" || v === null) return v;
  return Object.fromEntries(
    Object.entries(v)
      .filter(([k, x]) => !(IDS.has(k) && typeof x === "number"))
      .sort(([x], [y]) => (x < y ? -1 : 1))
      .map(([k, x]) => [k, said(x)]),
  );
}

/** A Project's columns that are the copy's own: it's private until it's published, as a repository is. */
const PROJECT_OWN: ReadonlySet<string> = new Set([
  "id",
  "owner_id",
  "number",
  "public",
]);

/** Every row of a Project's export at `here` looked for in the one at `there`. */
function compareProject(here: string, there: string): Rows {
  const skipped: Record<string, number> = {};
  const differs: string[] = [];
  let compared = 0;
  const sides = [here, there].map((dir) => {
    const { columns, rows } = tableAt(dir, "repositories");
    const names = new Map(
      rows.map((r) => [
        r[columns.indexOf("id")],
        r[columns.indexOf("full_name")] ?? r[columns.indexOf("name")],
      ]),
    );
    return (table: string): { columns: readonly string[]; rows: Row[] } => {
      const t = tableAt(dir, table);
      return {
        columns: t.columns,
        rows: t.rows.map((r) =>
          Object.fromEntries(
            t.columns.map((c, i): [string, unknown] => {
              const v = r[i];
              if (c === "repo_id") return [c, names.get(v) ?? null];
              // A person's id, whose login is in the next column.
              if (c !== "id" && IDS.has(c)) return [c, null];
              return [c, typeof v === "string" ? said(asJson(v)) : v];
            }),
          ),
        ),
      };
    };
  });
  const [was, is] = sides;
  if (was === undefined || is === undefined)
    return { compared, skipped, differs };
  const m = JSON.parse(readFileSync(join(here, "manifest.json"), "utf8")) as {
    tables: Table[];
  };
  for (const { name } of m.tables) {
    if (name === "repositories" || name in NOT_BY_ROW) continue;
    const want = was(name);
    const have = is(name);
    compared += want.rows.length;
    differs.push(
      ...lookFor(
        name,
        want.columns.filter((c) => name !== "project" || !PROJECT_OWN.has(c)),
        want.rows,
        have.rows,
      ),
    );
  }
  return { compared, skipped, differs };
}

/** Text that's a JSON object or list, read; any other text as it is. */
function asJson(text: string): unknown {
  if (!/^[[{]/.test(text)) return text;
  try {
    const v: unknown = JSON.parse(text);
    return v;
  } catch {
    return text;
  }
}

/** An owner's statuses, each looked for by its words, who said it, when, and what it names. */
function compareStatuses(here: string, there: string): Rows {
  const read = (file: string): Row[] =>
    existsSync(file)
      ? readFileSync(file, "utf8")
          .split("\n")
          .filter((l) => l !== "")
          .map((l) => said(JSON.parse(l)) as Row)
      : [];
  const want = read(here);
  const columns = [...new Set(want.flatMap((r) => Object.keys(r)))];
  return {
    compared: want.length,
    skipped: {},
    differs: lookFor("statuses", columns, want, read(there)),
  };
}

export type { Rows };
export { compareProject, compareRows, compareStatuses, ITS_OWN, NOT_BY_ROW };

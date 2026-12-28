// The Project Domain's tables (migrations/projects): the Project, its fields, items and values. Every
// statement reads or writes one Project's rows by key, or a page of them by an index; nothing here
// reaches beyond the object.
import type { SqlStorage } from "@cloudflare/workers-types";
import type { StatusFacts } from "@githost/directory/projects";
import type { Migration } from "@githost/lib/migrate";
import migration0019 from "../../migrations/projects/0019-tables.sql";
import migration0020 from "../../migrations/projects/0020-no-folder.sql";
import migration0021 from "../../migrations/projects/0021-status-updates.sql";
import migration0022 from "../../migrations/projects/0022-moved-at.sql";
import migration0023 from "../../migrations/projects/0023-no-seeding.sql";
import migration0024 from "../../migrations/projects/0024-charts-over-time.sql";
import migration0025 from "../../migrations/projects/0025-multi-select.sql";
import migration0026 from "../../migrations/projects/0026-state-log.sql";
import migration0027 from "../../migrations/projects/0027-more-workflows.sql";
import migration0028 from "../../migrations/projects/0028-team-collaborators.sql";
import migration0029 from "../../migrations/projects/0029-chart-measures.sql";
import migration0030 from "../../migrations/projects/0030-counts-shown.sql";
import migration0031 from "../../migrations/projects/0031-workflow-filters.sql";
import migration0032 from "../../migrations/projects/0032-no-export.sql";
import migration0033 from "../../migrations/projects/0033-deleted-items.sql";
import migration0034 from "../../migrations/projects/0034-listing.sql";
import migration0035 from "../../migrations/projects/0035-deletion.sql";
import migration0036 from "../../migrations/projects/0036-deleted-fields.sql";
import migration0037 from "../../migrations/projects/0037-maker.sql";
import * as ProjectsFilter from "./projects-filter.ts";
import * as Projects from "./projects.ts";

const projectsMigrations: readonly Migration[] = [
  { aspect: "projects", version: 19, name: "tables", sql: migration0019 },
  { aspect: "projects", version: 20, name: "no-folder", sql: migration0020 },
  {
    aspect: "projects",
    version: 21,
    name: "status-updates",
    sql: migration0021,
  },
  { aspect: "projects", version: 22, name: "moved-at", sql: migration0022 },
  { aspect: "projects", version: 23, name: "no-seeding", sql: migration0023 },
  {
    aspect: "projects",
    version: 24,
    name: "charts-over-time",
    sql: migration0024,
  },
  { aspect: "projects", version: 25, name: "multi-select", sql: migration0025 },
  { aspect: "projects", version: 26, name: "state-log", sql: migration0026 },
  {
    aspect: "projects",
    version: 27,
    name: "more-workflows",
    sql: migration0027,
  },
  {
    aspect: "projects",
    version: 28,
    name: "team-collaborators",
    sql: migration0028,
  },
  {
    aspect: "projects",
    version: 29,
    name: "chart-measures",
    sql: migration0029,
  },
  {
    aspect: "projects",
    version: 30,
    name: "counts-shown",
    sql: migration0030,
  },
  {
    aspect: "projects",
    version: 31,
    name: "workflow-filters",
    sql: migration0031,
  },
  {
    aspect: "projects",
    version: 32,
    name: "no-export",
    sql: migration0032,
  },
  {
    aspect: "projects",
    version: 33,
    name: "deleted-items",
    sql: migration0033,
  },
  { aspect: "projects", version: 34, name: "listing", sql: migration0034 },
  { aspect: "projects", version: 35, name: "deletion", sql: migration0035 },
  {
    aspect: "projects",
    version: 36,
    name: "deleted-fields",
    sql: migration0036,
  },
  { aspect: "projects", version: 37, name: "maker", sql: migration0037 },
];

// ---- the Project ----

type ProjectRow = {
  id: number;
  owner_id: number;
  owner_login: string;
  owner_type: "User" | "Organization";
  number: number;
  title: string;
  short_description: string | null;
  readme: string | null;
  public: number;
  closed_at: number | null;
  creator: string;
  base_role: Projects.ProjectRole | "none";
  template: number;
  created_at: number;
  updated_at: number;
};

/** A person as stored: JSON written only by this module from a checked ProjectPerson. */
const person = (s: string): Projects.ProjectPerson =>
  JSON.parse(s) as Projects.ProjectPerson;

const projectOf = (r: ProjectRow): Omit<Projects.ProjectVal, "status"> => ({
  id: r.id,
  ownerId: r.owner_id,
  ownerLogin: r.owner_login,
  ownerType: r.owner_type,
  number: r.number,
  title: r.title,
  shortDescription: r.short_description,
  readme: r.readme,
  public: r.public === 1,
  closedAt: r.closed_at,
  creator: person(r.creator),
  baseRole: r.base_role,
  template: r.template === 1,
  createdAt: r.created_at,
  updatedAt: r.updated_at,
});

/** The Project, or undefined before its construction. */
function selectProject(sql: SqlStorage): Projects.ProjectVal | undefined {
  const [row] = sql.exec<ProjectRow>("SELECT * FROM project").toArray();
  if (row === undefined) return undefined;
  // Its newest status update, which its header says: one more row, the highest id.
  const [status] = selectStatusUpdates(sql, 1, null).updates;
  return { ...projectOf(row), status: status ?? null };
}

function insertProject(
  sql: SqlStorage,
  c: Projects.ProjectCreate,
  at: number,
): Projects.ProjectVal {
  sql.exec(
    "INSERT INTO project (id, owner_id, owner_login, owner_type, number, title, creator, base_role, created_at, updated_at, unlisted) " +
      // Its making tells the directory itself, and fails when it can't.
      "VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0)",
    c.id,
    c.ownerId,
    c.ownerLogin,
    c.ownerType,
    c.number,
    c.title,
    JSON.stringify(c.creator),
    // An organization's members write, so its people (and their agents) can file (PROJECTS-V2.md).
    c.ownerType === "Organization" ? "write" : "none",
    at,
    at,
  );
  const made = selectProject(sql);
  if (made === undefined) throw new Error("project row missing after insert");
  return made;
}

function updateProject(
  sql: SqlStorage,
  p: Projects.ProjectVal,
  at: number,
): void {
  sql.exec(
    "UPDATE project SET title = ?, short_description = ?, readme = ?, public = ?, closed_at = ?, template = ?, updated_at = ?",
    p.title,
    p.shortDescription,
    p.readme,
    p.public ? 1 : 0,
    p.closedAt,
    p.template ? 1 : 0,
    at,
  );
}

function setBaseRole(
  sql: SqlStorage,
  role: Projects.ProjectRole | "none",
  at: number,
): void {
  sql.exec("UPDATE project SET base_role = ?, updated_at = ?", role, at);
}

function touchProject(sql: SqlStorage, at: number): void {
  sql.exec("UPDATE project SET updated_at = ?", at);
}

/** Each Project's deletion as its object last read it, null for one that's there: every request asks. */
const deletions = new WeakMap<SqlStorage, Projects.ProjectDeletion | null>();

/** The Project's deletion, read once while the object is awake; undefined for one that's there. */
function selectDeletion(sql: SqlStorage): Projects.ProjectDeletion | undefined {
  const known = deletions.get(sql);
  if (known !== undefined) return known ?? undefined;
  const [row] = sql
    .exec<{ at: number; by: string; ending: number }>(
      "SELECT deleted_at AS at, deleted_by AS by, ending FROM project WHERE deleted_at IS NOT NULL",
    )
    .toArray();
  const found =
    row === undefined
      ? undefined
      : { at: row.at, by: person(row.by), ending: row.ending === 1 };
  deletions.set(sql, found ?? null);
  return found;
}

/** Deleted, by whom; in an act of the audit log's, as each of these three is. */
function setDeleted(
  sql: SqlStorage,
  at: number,
  by: Projects.ProjectPerson,
): void {
  deletions.delete(sql);
  sql.exec(
    "UPDATE project SET deleted_at = ?, deleted_by = ?",
    at,
    JSON.stringify(by),
  );
}

function setRestored(sql: SqlStorage): void {
  deletions.delete(sql);
  sql.exec("UPDATE project SET deleted_at = NULL, deleted_by = NULL");
}

/** Going for good: nothing sets it back. */
function setEnding(sql: SqlStorage): void {
  deletions.delete(sql);
  sql.exec("UPDATE project SET ending = 1");
}

// ---- what the directory has of it (projects-ops.ts tell, relist) ----

/**
 * The directory may not have what's here; the alarm tells it by `at`, or sooner where it was to
 * already. Which telling this is since the directory last agreed, from 1.
 */
function setUnlisted(sql: SqlStorage, at: number): number {
  return sql
    .exec<{ unlisted: number }>(
      "UPDATE project SET unlisted = unlisted + 1, list_at = iif(unlisted > 0, min(list_at, ?1), ?1) RETURNING unlisted",
      at,
    )
    .one().unlisted;
}

/** setUnlisted for the alarm's own try: the next is at `at`, not when this one was due. */
function setRelisting(sql: SqlStorage, at: number): number {
  return sql
    .exec<{ unlisted: number }>(
      "UPDATE project SET unlisted = unlisted + 1, list_at = ? RETURNING unlisted",
      at,
    )
    .one().unlisted;
}

/** The directory has what's here, unless something changed since `telling`. */
function setListed(sql: SqlStorage, telling: number): void {
  sql.exec(
    "UPDATE project SET unlisted = 0, list_tries = 0 WHERE unlisted = ?",
    telling,
  );
}

/** One more of the alarm's tries failed: the next is at `at`. */
function setListFailed(sql: SqlStorage, at: number): void {
  sql.exec("UPDATE project SET list_tries = list_tries + 1, list_at = ?", at);
}

/** When the alarm next tells the directory, and its failed tries; undefined while the directory agrees. */
function selectUnlisted(
  sql: SqlStorage,
): { readonly at: number; readonly tries: number } | undefined {
  return sql
    .exec<{ at: number; tries: number }>(
      "SELECT list_at AS at, list_tries AS tries FROM project WHERE unlisted > 0",
    )
    .toArray()[0];
}

// ---- fields ----

type FieldRow = {
  field_id: number;
  name: string;
  data_type: Projects.FieldType;
  position: number;
  config: string | null;
  created_at: number;
  updated_at: number;
};

type OptionRow = {
  field_id: number;
  option_id: string;
  name: string;
  color: Projects.OptionColor;
  description: string;
  position: number;
};

type IterationRow = {
  field_id: number;
  iteration_id: string;
  title: string;
  start_date: string;
  duration: number;
};

const iterationOfRow = (i: IterationRow): Projects.FieldIteration => ({
  id: i.iteration_id,
  title: i.title,
  startDate: i.start_date,
  duration: i.duration,
});

/** The most upcoming iterations a field keeps while the object is awake, the earliest first. */
const KEPT_UPCOMING = 50;
/** The most completed iterations a field keeps while the object is awake, the latest ones. */
const KEPT_COMPLETED = 3;

/** Today as the iterations' window reads it: a UTC calendar day, `YYYY-MM-DD`. */
const today = (): string => new Date().toISOString().slice(0, 10);

/** The day after an iteration's last: it's completed from then on. */
const endOf = (it: Projects.FieldIteration): string =>
  new Date(Date.parse(it.startDate + "T00:00:00Z") + it.duration * 86_400_000)
    .toISOString()
    .slice(0, 10);

const byStart = (
  a: Projects.FieldIteration,
  b: Projects.FieldIteration,
): number =>
  a.startDate < b.startDate
    ? -1
    : a.startDate > b.startDate
      ? 1
      : a.id < b.id
        ? -1
        : a.id > b.id
          ? 1
          : 0;

/**
 * The iterations a field keeps while the object is awake, of `all` (in startDate order) on `day`:
 * the active one (`day` within [startDate, startDate + duration)), the next KEPT_UPCOMING to start,
 * and the last KEPT_COMPLETED to end; in startDate order. The rest are read by id when an item
 * names one (fieldsNaming) or a write gives one (hasIteration).
 */
function iterationWindow(
  all: readonly Projects.FieldIteration[],
  day: string,
): Projects.FieldIteration[] {
  const keep = new Set([
    ...all.filter((i) => i.startDate <= day && day < endOf(i)),
    ...all.filter((i) => i.startDate > day).slice(0, KEPT_UPCOMING),
    ...all.filter((i) => endOf(i) <= day).slice(-KEPT_COMPLETED),
  ]);
  return all.filter((i) => keep.has(i));
}

/** The longest an iteration runs (projects-ops.ts iterationOf): one active on a day started within this many days of it. */
const MAX_ITERATION_DAYS = 98;
/**
 * The most iterations started within MAX_ITERATION_DAYS of a day that are read for its active ones:
 * iterations that don't overlap, each a day at least, number at most 98 there. Only overlapping
 * ones, which nothing refuses, could reach past it.
 */
const READ_RECENT = 100;

/** `day` less `days` days, `YYYY-MM-DD`. */
const daysBefore = (day: string, days: number): string =>
  new Date(Date.parse(day + "T00:00:00Z") - days * 86_400_000)
    .toISOString()
    .slice(0, 10);

const ITERATION_COLUMNS =
  "SELECT field_id, iteration_id, title, start_date, duration FROM field_iterations ";

/**
 * A field's window on `day` (iterationWindow's), read on field_iterations_start in its order with a
 * LIMIT, so it doesn't grow with the iterations the field has had: the next KEPT_UPCOMING to start;
 * those started in the MAX_ITERATION_DAYS up to `day` (at most READ_RECENT), which hold every one
 * active on `day`, as no iteration runs longer; and, when fewer than KEPT_COMPLETED of those have
 * ended, the latest KEPT_COMPLETED started before them (each of which has ended). Two or three reads,
 * each at most its LIMIT's rows.
 */
function keptIterationsOf(
  sql: SqlStorage,
  fieldId: number,
  day: string,
): Projects.FieldIteration[] {
  const upcoming = sql
    .exec<IterationRow>(
      ITERATION_COLUMNS +
        "WHERE field_id = ? AND start_date > ? ORDER BY start_date, iteration_id LIMIT ?",
      fieldId,
      day,
      KEPT_UPCOMING,
    )
    .toArray()
    .map(iterationOfRow);
  const since = daysBefore(day, MAX_ITERATION_DAYS);
  const recent = sql
    .exec<IterationRow>(
      ITERATION_COLUMNS +
        "WHERE field_id = ? AND start_date > ? AND start_date <= ? ORDER BY start_date, iteration_id LIMIT ?",
      fieldId,
      since,
      day,
      READ_RECENT,
    )
    .toArray()
    .map(iterationOfRow);
  const recentlyEnded = recent.filter((i) => endOf(i) <= day).length;
  const older =
    recentlyEnded >= KEPT_COMPLETED
      ? []
      : sql
          .exec<IterationRow>(
            ITERATION_COLUMNS +
              "WHERE field_id = ? AND start_date <= ? ORDER BY start_date DESC, iteration_id DESC LIMIT ?",
            fieldId,
            since,
            KEPT_COMPLETED - recentlyEnded,
          )
          .toArray()
          .map(iterationOfRow);
  return iterationWindow([...older, ...recent, ...upcoming].sort(byStart), day);
}

/**
 * The fields `rows` name, with their options (one read, whatever the count) and each iteration
 * field's kept window of iterations on `day` (two or three bounded reads per iteration field, keptIterationsOf): every
 * field's (the wake's fill, which reads every option) or one field's (fieldChanged), on the tables'
 * primary keys. A list of ids would read each id as a row besides (json_each), and an ORDER BY no
 * index gives would read each row twice (its sort's), so they're put in order here.
 */
function fieldsOf(
  sql: SqlStorage,
  rows: readonly FieldRow[],
  day: string,
): Projects.FieldVal[] {
  const [one] = rows;
  if (one === undefined) return [];
  const where = rows.length === 1 ? "WHERE field_id = ? " : "";
  const ids = rows.length === 1 ? [one.field_id] : [];
  const options = sql
    .exec<OptionRow>(
      "SELECT field_id, option_id, name, color, description, position FROM field_options " +
        where,
      ...ids,
    )
    .toArray()
    .sort((a, b) =>
      a.field_id === b.field_id
        ? a.position - b.position
        : a.field_id - b.field_id,
    );
  return rows.map((r) => {
    // Written only by insertField and setIteration, from checked numbers.
    const config =
      r.config === null
        ? null
        : (JSON.parse(r.config) as { startDay: number; duration: number });
    return {
      fieldId: r.field_id,
      name: r.name,
      dataType: r.data_type,
      position: r.position,
      options: options
        .filter((o) => o.field_id === r.field_id)
        .map((o) => ({
          id: o.option_id,
          name: o.name,
          color: o.color,
          description: o.description,
        })),
      iteration:
        config === null
          ? null
          : {
              startDay: config.startDay,
              duration: config.duration,
              iterations: keptIterationsOf(sql, r.field_id, day),
            },
      createdAt: r.created_at,
      updatedAt: r.updated_at,
    };
  });
}

/**
 * `fields` (selectFields') with the iterations `items` name, and those of `also`, that aren't in
 * their field's kept window, read in one statement on the primary key, each put in its field in startDate order. No
 * read when every one named is kept.
 */
function fieldsNaming(
  sql: SqlStorage,
  fields: readonly Projects.FieldVal[],
  items: readonly Projects.ItemVal[],
  also?: { readonly fieldId: number; readonly ids: readonly string[] },
): Projects.FieldVal[] {
  const keptIds = new Map(
    fields.flatMap((f): [number, Set<string>][] =>
      f.iteration === null
        ? []
        : [[f.fieldId, new Set(f.iteration.iterations.map((i) => i.id))]],
    ),
  );
  const missing = new Map<string, readonly [number, string]>();
  const name = (fieldId: number, id: string): void => {
    if (keptIds.get(fieldId)?.has(id) === false)
      missing.set(String(fieldId) + ":" + id, [fieldId, id]);
  };
  for (const item of items)
    for (const v of item.values)
      if (v.kind === "iteration") name(v.fieldId, v.iterationId);
  for (const id of also?.ids ?? []) name(also?.fieldId ?? 0, id);
  if (missing.size === 0) return [...fields];
  const found = sql
    .exec<IterationRow>(
      "SELECT fi.field_id, fi.iteration_id, fi.title, fi.start_date, fi.duration FROM json_each(?) j " +
        "JOIN field_iterations fi ON fi.field_id = json_extract(j.value, '$[0]') AND fi.iteration_id = json_extract(j.value, '$[1]')",
      JSON.stringify([...missing.values()]),
    )
    .toArray();
  return fields.map((f) => {
    const more = found.filter((r) => r.field_id === f.fieldId);
    return f.iteration === null || more.length === 0
      ? f
      : {
          ...f,
          iteration: {
            ...f.iteration,
            iterations: [
              ...f.iteration.iterations,
              ...more.map(iterationOfRow),
            ].sort(byStart),
          },
        };
  });
}

/** The most iteration fields a filter's far offsets are read for (fieldsTitled): a Project seldom has two. */
const MAX_REACHED_FIELDS = 2;

/**
 * `fields` with the iterations `filters` name that aren't in their field's kept window, so the filter
 * reads them in order. For each qualifier naming an ITERATION field: each title it names (a value, or
 * a side of a range or comparison) that no kept iteration has, case aside, one point read on
 * field_iterations_title; and when a keyword's offset reaches past the kept window (`@current-5`
 * when KEPT_COMPLETED are kept, ProjectsFilter.iterationReach), the iterations from today back or
 * forward as far as it reaches, read on field_iterations_start with a LIMIT of at most
 * MAX_ITERATION_OFFSET + 3 rows, one read each way for each of the first MAX_REACHED_FIELDS fields
 * that need it (so at most 2 × 2 × 53 = 212 rows, whatever the filter); a further field's offsets count
 * among the iterations in hand. What's found is put in its field in startDate order. No read when
 * everything named is kept.
 */
function fieldsTitled(
  sql: SqlStorage,
  fields: readonly Projects.FieldVal[],
  filters: readonly (string | null)[],
): Projects.FieldVal[] {
  const missing = new Map<string, readonly [number, string]>();
  const back = new Map<number, number>();
  const ahead = new Map<number, number>();
  for (const filter of filters) {
    if (filter === null) continue;
    for (const t of ProjectsFilter.parse(filter)) {
      if (t.kind !== "qualifier" || t.name === "has" || t.name === "no")
        continue;
      const f = ProjectsFilter.fieldNamed(fields, t.name);
      if (f === undefined || f.iteration === null) continue;
      const kept = f.iteration.iterations;
      for (const v of t.values) {
        const reach = ProjectsFilter.iterationReach(v);
        back.set(f.fieldId, Math.max(back.get(f.fieldId) ?? 0, reach.back));
        ahead.set(f.fieldId, Math.max(ahead.get(f.fieldId) ?? 0, reach.ahead));
        for (const title of reach.titles) {
          const want = title.toLowerCase();
          if (kept.some((i) => i.title.toLowerCase() === want)) continue;
          missing.set(String(f.fieldId) + ":" + want, [f.fieldId, title]);
        }
      }
    }
  }
  const day = today();
  const far = [
    ...new Set([
      ...[...back].filter(([, n]) => n > KEPT_COMPLETED).map(([id]) => id),
      ...[...ahead].filter(([, n]) => n > KEPT_UPCOMING).map(([id]) => id),
    ]),
  ].slice(0, MAX_REACHED_FIELDS);
  const reached = [
    ...[...back]
      .filter(([id, n]) => n > KEPT_COMPLETED && far.includes(id))
      .flatMap(([fieldId, n]) =>
        sql
          .exec<IterationRow>(
            ITERATION_COLUMNS +
              "WHERE field_id = ? AND start_date <= ? ORDER BY start_date DESC, iteration_id DESC LIMIT ?",
            fieldId,
            day,
            n + 2,
          )
          .toArray(),
      ),
    ...[...ahead]
      .filter(([id, n]) => n > KEPT_UPCOMING && far.includes(id))
      .flatMap(([fieldId, n]) =>
        sql
          .exec<IterationRow>(
            ITERATION_COLUMNS +
              "WHERE field_id = ? AND start_date > ? ORDER BY start_date, iteration_id LIMIT ?",
            fieldId,
            day,
            n + 1,
          )
          .toArray(),
      ),
  ];
  if (missing.size === 0 && reached.length === 0) return [...fields];
  const found = [
    ...reached,
    ...[...missing.values()].flatMap(([fieldId, title]) =>
      sql
        .exec<IterationRow>(
          ITERATION_COLUMNS + "WHERE field_id = ? AND title = ? COLLATE NOCASE",
          fieldId,
          title,
        )
        .toArray(),
    ),
  ].map((r) => [r.field_id, iterationOfRow(r)] as const);
  return fields.map((f) => {
    if (f.iteration === null) return f;
    const ids = new Set(f.iteration.iterations.map((i) => i.id));
    const more = found
      .filter(([fieldId, i]) => {
        if (fieldId !== f.fieldId || ids.has(i.id)) return false;
        ids.add(i.id);
        return true;
      })
      .map(([, i]) => i);
    return more.length === 0
      ? f
      : {
          ...f,
          iteration: {
            ...f.iteration,
            iterations: [...f.iteration.iterations, ...more].sort(byStart),
          },
        };
  });
}

/** Whether field `fieldId` holds iteration `iterationId`, kept or not: one row on the primary key. */
const hasIteration = (
  sql: SqlStorage,
  fieldId: number,
  iterationId: string,
): boolean =>
  sql
    .exec(
      "SELECT 1 FROM field_iterations WHERE field_id = ? AND iteration_id = ?",
      fieldId,
      iterationId,
    )
    .toArray().length > 0;

// ---- what the object keeps while it's awake ----
//
// Nearly every request reads the Project's fields (with their options and iterations) and its
// views: about 100 to 250 rows, before it does anything. They change only through this file's
// writes, in this object, so the object keeps them in memory from the first read until a write
// here changes them, and that write drops them, to be read again when next asked. A view
// depends on the fields (it names only those still here), so a field's change drops the views
// too. Nothing rolls back a write to these tables (no transaction holds one), so a dropped copy
// can't outlive what the table holds. Keyed by the SqlStorage the Domain holds for its life
// (projects-domain.ts): a new one, as after a restart, starts with nothing kept.

interface Kept {
  fields: readonly Projects.FieldVal[] | undefined;
  /** The day `fields` were filled on: their iterations' window is that day's (iterationWindow). */
  day: string | undefined;
  views: readonly Projects.ViewVal[] | undefined;
  /**
   * The open items with their values, by id (selectLiveItems): read whole on first ask, then kept
   * current by this file's writes to one item (insertItem, setValue, setArchived and the rest), which
   * change the copy as they change the row. A write to many items' rows at once (a field's values
   * cleared, every position renumbered) drops it, to be read again when next asked.
   */
  live: Map<number, Projects.ItemVal> | undefined;
  /** The deleted fields kept to be restored, the latest first (selectDeletedFields). */
  deletedFields: readonly Projects.DeletedField[] | undefined;
  /** `live` in the Project's order (position, then id): sorted in memory when next asked after a change. */
  order: readonly Projects.ItemVal[] | undefined;
}

const kept = new WeakMap<SqlStorage, Kept>();

function keptOf(sql: SqlStorage): Kept {
  const k = kept.get(sql);
  if (k !== undefined) return k;
  const made: Kept = {
    fields: undefined,
    day: undefined,
    views: undefined,
    live: undefined,
    order: undefined,
    deletedFields: undefined,
  };
  kept.set(sql, made);
  return made;
}

/** A field's removal, or its return: the fields, and the views that name them, are read again. */
const fieldsChanged = (sql: SqlStorage): void => {
  kept.delete(sql);
};

/**
 * Field `fieldId` made or changed: what's kept takes it as the table now holds it (one field's
 * rows, not every field's), last if it's new. The views are read again: they name fields.
 */
function fieldChanged(sql: SqlStorage, fieldId: number): void {
  const k = kept.get(sql);
  if (k === undefined) return;
  k.views = undefined;
  if (k.fields === undefined || k.day === undefined) return;
  if (k.day !== today()) {
    // Another day's window: the fields are read again, whole, when next asked.
    k.fields = undefined;
    return;
  }
  const [now] = fieldsOf(
    sql,
    sql
      .exec<FieldRow>("SELECT * FROM fields WHERE field_id = ?", fieldId)
      .toArray(),
    k.day,
  );
  if (now === undefined) {
    k.fields = undefined;
    return;
  }
  const at = k.fields.findIndex((f) => f.fieldId === fieldId);
  k.fields =
    at === -1
      ? [...k.fields, now]
      : k.fields.map((f, i) => (i === at ? now : f));
}

/** A view changed: the views are read again. */
const viewsChanged = (sql: SqlStorage): void => {
  const k = kept.get(sql);
  if (k !== undefined) k.views = undefined;
};

/** Many items' rows or values changed at once: the open items are read again, whole, when next asked. */
const liveDropped = (sql: SqlStorage): void => {
  const k = kept.get(sql);
  if (k === undefined) return;
  k.live = undefined;
  k.order = undefined;
};

/**
 * One item as it now stands, or undefined when it's gone or archived, into the kept open items (if
 * they're kept): `change` takes the kept item, if it's there, and gives its new value.
 */
function liveChanged(
  sql: SqlStorage,
  itemId: number,
  change: (was: Projects.ItemVal | undefined) => Projects.ItemVal | undefined,
): void {
  const live = kept.get(sql)?.live;
  if (live === undefined) return;
  const was = live.get(itemId);
  const now = change(was);
  if (now === was) return;
  if (now === undefined) live.delete(itemId);
  else live.set(itemId, now);
  const k = keptOf(sql);
  // Its order changes only when it comes, goes or moves.
  if (was === undefined || now === undefined || was.position !== now.position)
    k.order = undefined;
  else if (k.order !== undefined)
    k.order = k.order.map((i) => (i.itemId === itemId ? now : i));
}

/** The Project's storage is gone (deleteAll): nothing of it is kept. */
const forget = (sql: SqlStorage): void => {
  kept.delete(sql);
  deletions.delete(sql);
};

/**
 * The fields, read once a day while the object is awake (see Kept): a new day moves each iteration
 * field's window (iterationWindow), so an object awake past midnight (UTC) reads them again.
 */
function keptFields(sql: SqlStorage): readonly Projects.FieldVal[] {
  const k = keptOf(sql);
  const day = today();
  if (k.fields !== undefined && k.day === day) return k.fields;
  const fields = fieldsOf(
    sql,
    sql
      .exec<FieldRow>("SELECT * FROM fields")
      .toArray()
      .sort((a, b) => a.position - b.position),
    day,
  );
  k.fields = fields;
  k.day = day;
  return fields;
}

/** Every field, in their order (at most MAX_FIELDS). */
function selectFields(sql: SqlStorage): Projects.FieldVal[] {
  return [...keptFields(sql)];
}

function selectField(
  sql: SqlStorage,
  fieldId: number,
): Projects.FieldVal | undefined {
  return keptFields(sql).find((f) => f.fieldId === fieldId);
}

function countFields(sql: SqlStorage): number {
  return keptFields(sql).length;
}

function fieldNamed(sql: SqlStorage, name: string): number | undefined {
  const lc = name.toLowerCase();
  return keptFields(sql).find((f) => f.name.toLowerCase() === lc)?.fieldId;
}

/** A new field, last in the list; its options and iterations as given (ids already chosen). */
function insertField(
  sql: SqlStorage,
  f: {
    readonly name: string;
    readonly dataType: Projects.FieldType;
    readonly options: readonly Projects.FieldOption[];
    readonly iteration: Projects.IterationConfig | null;
  },
  at: number,
): number {
  // Last, after the kept fields: a max over the table would read every field (fields.position has
  // no index), and a field's own read is what the kept copy is for.
  const position = Math.max(0, ...keptFields(sql).map((k) => k.position)) + 1;
  const [row] = sql
    .exec<{ field_id: number }>(
      "INSERT INTO fields (name, name_lc, data_type, position, config, created_at, updated_at) " +
        "VALUES (?, ?, ?, ?, ?, ?, ?) RETURNING field_id",
      f.name,
      f.name.toLowerCase(),
      f.dataType,
      position,
      f.iteration === null
        ? null
        : JSON.stringify({
            startDay: f.iteration.startDay,
            duration: f.iteration.duration,
          }),
      at,
      at,
    )
    .toArray();
  if (row === undefined) throw new Error("field insert returned no row");
  writeOptions(sql, row.field_id, f.options);
  if (f.iteration !== null) writeIterations(sql, row.field_id, f.iteration);
  fieldChanged(sql, row.field_id);
  return row.field_id;
}

function renameField(
  sql: SqlStorage,
  fieldId: number,
  name: string,
  at: number,
): void {
  sql.exec(
    "UPDATE fields SET name = ?, name_lc = ?, updated_at = ? WHERE field_id = ?",
    name,
    name.toLowerCase(),
    at,
    fieldId,
  );
  fieldChanged(sql, fieldId);
}

/** A single select's options, replaced: values naming an option no longer there are cleared. */
function setOptions(
  sql: SqlStorage,
  fieldId: number,
  options: readonly Projects.FieldOption[],
): void {
  writeOptions(sql, fieldId, options);
  fieldChanged(sql, fieldId);
}

/**
 * When one of `had`, a field's options or iterations before a write, is gone after it: the values
 * naming it go a page an alarm (fillOpenValues), and no read gives them meanwhile (valueReader).
 */
function valuesStale(
  sql: SqlStorage,
  fieldId: number,
  had: ReadonlySet<string>,
): void {
  if (had.size === 0) return;
  const has = choicesOf(sql, fieldId);
  if ([...had].every((id) => has.has(id))) return;
  // A multi-select's (migration 0024): no open_fields row, so the update below finds none.
  sql.exec(
    "INSERT INTO stale_options (field_id, after) " +
      "SELECT field_id, 0 FROM fields WHERE field_id = ? AND data_type = 'MULTI_SELECT' " +
      "ON CONFLICT (field_id) DO UPDATE SET after = 0",
    fieldId,
  );
  sql.exec(
    "UPDATE open_fields SET stale_after = 0 WHERE field_id = ?",
    fieldId,
  );
  liveDropped(sql);
}

const PENDING = "state != 'filled' OR stale_after IS NOT NULL";

/**
 * What a stored value reads as: undefined for one whose field is deleted, kept for a restore or not, or
 * whose option or iteration is; a multi-select's less the options that are. Nearly always there's none:
 * one look at open_fields' pending index and at stale_options, empty, and the kept deleted fields.
 */
function valueReader(
  sql: SqlStorage,
): (v: ValueRow) => Projects.ItemValue | undefined {
  const stale = sql
    .exec<{ field_id: number; gone: number }>(
      // A restored field's row may still say 'clearing' (migration 0036), so it's `fields` that says.
      "SELECT field_id, state = 'clearing' AND NOT EXISTS " +
        "(SELECT 1 FROM fields f WHERE f.field_id = o.field_id) AS gone " +
        "FROM open_fields o WHERE (" +
        PENDING +
        ") AND stale_after IS NOT NULL " +
        "UNION ALL SELECT field_id, 0 FROM stale_options",
    )
    .toArray();
  const deleted = selectDeletedFields(sql);
  if (stale.length === 0 && deleted.length === 0) return valueOf;
  const has = new Map<number, ReadonlySet<string> | undefined>(
    stale.map((f) => [
      f.field_id,
      f.gone === 1 ? undefined : choicesOf(sql, f.field_id),
    ]),
  );
  for (const f of deleted) has.set(f.fieldId, undefined);
  return (v) => {
    const value = valueOf(v);
    if (!has.has(v.field_id)) return value;
    const choices = has.get(v.field_id);
    if (choices === undefined) return undefined;
    switch (value.kind) {
      case "option":
        return choices.has(value.optionId) ? value : undefined;
      case "iteration":
        return choices.has(value.iterationId) ? value : undefined;
      case "options": {
        const optionIds = value.optionIds.filter((id) => choices.has(id));
        return optionIds.length === 0 ? undefined : { ...value, optionIds };
      }
      default:
        return value;
    }
  };
}

/** The ids of a field's options or iterations, every one it holds. */
const choicesOf = (sql: SqlStorage, fieldId: number): Set<string> =>
  new Set(
    sql
      .exec<{ id: string }>(
        "SELECT option_id AS id FROM field_options WHERE field_id = ? " +
          "UNION ALL SELECT iteration_id FROM field_iterations WHERE field_id = ?",
        fieldId,
        fieldId,
      )
      .toArray()
      .map((r) => r.id),
  );

function writeOptions(
  sql: SqlStorage,
  fieldId: number,
  options: readonly Projects.FieldOption[],
): void {
  const had = choicesOf(sql, fieldId);
  sql.exec("DELETE FROM field_options WHERE field_id = ?", fieldId);
  options.forEach((o, i) =>
    sql.exec(
      "INSERT INTO field_options (field_id, option_id, name, color, description, position) VALUES (?, ?, ?, ?, ?, ?)",
      fieldId,
      o.id,
      o.name,
      o.color,
      o.description,
      i + 1,
    ),
  );
  valuesStale(sql, fieldId, had);
}

/**
 * An iteration field's settings, and its iterations as the client saw them replaced: those in the
 * kept window today (iterationWindow) and those `c` names by id go, then `c`'s are written. Any
 * other stored iteration (an older completed one the client couldn't see) stays as it is. Values
 * naming one no longer there are cleared.
 */
function setIterations(
  sql: SqlStorage,
  fieldId: number,
  c: Projects.IterationConfig,
): void {
  writeIterations(sql, fieldId, c);
  fieldChanged(sql, fieldId);
}

function writeIterations(
  sql: SqlStorage,
  fieldId: number,
  c: Projects.IterationConfig,
): void {
  sql.exec(
    "UPDATE fields SET config = ? WHERE field_id = ?",
    JSON.stringify({ startDay: c.startDay, duration: c.duration }),
    fieldId,
  );
  // What a client was shown of the field today (its kept window): only those, and the ones the patch
  // names, are replaced; every older one stays.
  const had = choicesOf(sql, fieldId);
  const seen = [
    ...new Set([
      ...keptIterationsOf(sql, fieldId, today()).map((i) => i.id),
      ...c.iterations.map((i) => i.id),
    ]),
  ];
  if (seen.length > 0)
    sql.exec(
      "DELETE FROM field_iterations WHERE field_id = ? AND iteration_id IN (SELECT value FROM json_each(?))",
      fieldId,
      JSON.stringify(seen),
    );
  for (const it of c.iterations)
    sql.exec(
      "INSERT INTO field_iterations (field_id, iteration_id, title, start_date, duration) VALUES (?, ?, ?, ?, ?)",
      fieldId,
      it.id,
      it.title,
      it.startDate,
      it.duration,
    );
  valuesStale(sql, fieldId, had);
}

function touchField(sql: SqlStorage, fieldId: number, at: number): void {
  sql.exec("UPDATE fields SET updated_at = ? WHERE field_id = ?", at, fieldId);
  fieldChanged(sql, fieldId);
}

/** How many items have a value in a field, and how many have each of its options or iterations. */
function fieldUse(sql: SqlStorage, fieldId: number): Projects.FieldUse {
  // Counted here rather than with GROUP BY, whose sort would read the rows a second time.
  let used = 0;
  const usedBy: Record<string, number> = {};
  const read = valueReader(sql);
  for (const r of sql.exec<ValueRow>(
    "SELECT item_id, field_id, kind, text, number FROM item_values WHERE field_id = ? LIMIT ?",
    fieldId,
    Projects.FIELD_USE_COUNTED,
  )) {
    const v = read(r);
    if (v === undefined) continue;
    used += 1;
    const ids =
      v.kind === "option"
        ? [v.optionId]
        : v.kind === "options"
          ? v.optionIds
          : v.kind === "iteration"
            ? [v.iterationId]
            : [];
    for (const id of ids) usedBy[id] = (usedBy[id] ?? 0) + 1;
  }
  return { used, usedBy };
}

type DeletedFieldRow = FieldRow & {
  options: string;
  deleted_at: number;
  deleted_by: string;
};

/**
 * A field goes, and the fields after it move up. It's kept with its values, which no read gives meanwhile
 * (valueReader), until it's restored (restoreField) or goes for good (endField). Its open_values go a page
 * an alarm (fillOpenValues).
 */
function deleteField(
  sql: SqlStorage,
  fieldId: number,
  at: number,
  by: Projects.ProjectPerson,
): void {
  const field = selectField(sql, fieldId);
  if (field === undefined) return;
  sql.exec(
    "INSERT INTO deleted_fields (field_id, name, data_type, position, config, options, created_at, updated_at, deleted_at, deleted_by) " +
      "SELECT field_id, name, data_type, position, config, ?, created_at, updated_at, ?, ? FROM fields WHERE field_id = ?",
    JSON.stringify(field.options),
    at,
    JSON.stringify(by),
    fieldId,
  );
  fieldsChanged(sql);
  const [row] = sql
    .exec<{ position: number }>(
      "DELETE FROM fields WHERE field_id = ? RETURNING position",
      fieldId,
    )
    .toArray();
  if (row === undefined) return;
  sql.exec(
    "UPDATE fields SET position = position - 1 WHERE position > ?",
    row.position,
  );
  sql.exec("DELETE FROM field_options WHERE field_id = ?", fieldId);
  sql.exec("DELETE FROM stale_options WHERE field_id = ?", fieldId);
}

/** The deleted fields still kept, the latest first (at most MAX_DELETED_FIELDS): read once while the object is awake. */
function selectDeletedFields(
  sql: SqlStorage,
): readonly Projects.DeletedField[] {
  const k = keptOf(sql);
  k.deletedFields ??= sql
    .exec<{
      field_id: number;
      name: string;
      data_type: Projects.FieldType;
      deleted_at: number;
      deleted_by: string;
    }>(
      "SELECT field_id, name, data_type, deleted_at, deleted_by FROM deleted_fields",
    )
    .toArray()
    .map((r) => ({
      fieldId: r.field_id,
      name: r.name,
      dataType: r.data_type,
      deletedAt: r.deleted_at,
      // Written only by deleteField.
      deletedBy: JSON.parse(r.deleted_by) as Projects.ProjectPerson,
    }))
    .sort((a, b) =>
      a.deletedAt === b.deletedAt
        ? b.fieldId - a.fieldId
        : b.deletedAt - a.deletedAt,
    );
  return k.deletedFields;
}

/**
 * A deleted field back under its id, called `name`, in its place among those there now, with its options,
 * iterations and values. The values are checked against its options and iterations again, a page an alarm,
 * as one may have been removed just before the field was: reads leave those out meanwhile.
 */
function restoreField(
  sql: SqlStorage,
  fieldId: number,
  name: string,
  at: number,
): void {
  const [row] = sql
    .exec<DeletedFieldRow>(
      "DELETE FROM deleted_fields WHERE field_id = ? RETURNING *",
      fieldId,
    )
    .toArray();
  if (row === undefined) return;
  const position = Math.min(row.position, countFields(sql) + 1);
  sql.exec(
    "UPDATE fields SET position = position + 1 WHERE position >= ?",
    position,
  );
  sql.exec(
    "INSERT INTO fields (field_id, name, name_lc, data_type, position, config, created_at, updated_at) " +
      "VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
    fieldId,
    name,
    name.toLowerCase(),
    row.data_type,
    position,
    row.config,
    row.created_at,
    at,
  );
  // Written only by deleteField. It had none before, so no value is stale by this alone.
  writeOptions(
    sql,
    fieldId,
    JSON.parse(row.options) as readonly Projects.FieldOption[],
  );
  sql.exec(
    "UPDATE open_fields SET stale_after = 0 WHERE field_id = ?",
    fieldId,
  );
  if (row.data_type === "MULTI_SELECT")
    sql.exec(
      "INSERT INTO stale_options (field_id, after) VALUES (?, 0)",
      fieldId,
    );
  fieldsChanged(sql);
}

/**
 * A deleted field goes for good: from here its values go a page an alarm (fillOpenValues), here and in
 * the items kept for issues deleted meanwhile, and then its iterations.
 */
function endField(sql: SqlStorage, fieldId: number): void {
  const [row] = sql
    .exec<{ field_id: number }>(
      "DELETE FROM deleted_fields WHERE field_id = ? RETURNING field_id",
      fieldId,
    )
    .toArray();
  if (row === undefined) return;
  keptOf(sql).deletedFields = undefined;
  sql.exec(
    "INSERT INTO open_fields (field_id, state, stale_after) VALUES (?, 'clearing', 0) " +
      "ON CONFLICT (field_id) DO UPDATE SET state = 'clearing', stale_after = 0",
    fieldId,
  );
}

// ---- items ----

type ItemRow = {
  item_id: number;
  content_type: "Issue" | "PullRequest" | "DraftIssue";
  facts: string;
  position: number;
  archived_at: number | null;
  creator: string;
  created_at: number;
  updated_at: number;
  moved_at: number | null;
};

type ValueRow = {
  item_id: number;
  field_id: number;
  kind: Projects.ItemValue["kind"];
  /** 'options' holds a JSON list of option ids. */
  text: string | null;
  number: number | null;
};

const valueOf = (v: ValueRow): Projects.ItemValue => {
  switch (v.kind) {
    case "number":
      return { fieldId: v.field_id, kind: "number", number: v.number ?? 0 };
    case "text":
      return { fieldId: v.field_id, kind: "text", text: v.text ?? "" };
    case "date":
      return { fieldId: v.field_id, kind: "date", date: v.text ?? "" };
    case "option":
      return { fieldId: v.field_id, kind: "option", optionId: v.text ?? "" };
    case "options":
      // Written only by setValue and clearOptions, from a list of ids.
      return {
        fieldId: v.field_id,
        kind: "options",
        optionIds: JSON.parse(v.text ?? "[]") as string[],
      };
    case "iteration":
      return {
        fieldId: v.field_id,
        kind: "iteration",
        iterationId: v.text ?? "",
      };
  }
};

/** Items with their values (one more read, whatever the count). */
function itemsOf(
  sql: SqlStorage,
  rows: readonly ItemRow[],
): Projects.ItemVal[] {
  if (rows.length === 0) return [];
  const read = valueReader(sql);
  const values = sql
    .exec<ValueRow>(
      "SELECT item_id, field_id, kind, text, number FROM item_values WHERE item_id IN (SELECT value FROM json_each(?))",
      JSON.stringify(rows.map((r) => r.item_id)),
    )
    .toArray();
  const byItem = Map.groupBy(values, (v) => v.item_id);
  return rows.map((r) => ({
    ...itemOfRow(r),
    values: (byItem.get(r.item_id) ?? []).flatMap((v) => {
      const value = read(v);
      return value === undefined ? [] : [value];
    }),
  }));
}

/** An item without its fields' values: whose it is and who it names, for one row read. */
type ItemAlone = Omit<Projects.ItemVal, "values">;

/** An item's row as its value, less its values. */
function itemOfRow(r: ItemRow): ItemAlone {
  return {
    itemId: r.item_id,
    // Written only by insertItem and setFacts/setDraft, from checked values.
    content:
      r.content_type === "DraftIssue"
        ? {
            type: "DraftIssue",
            draft: JSON.parse(r.facts) as Projects.DraftFacts,
          }
        : {
            type: r.content_type,
            facts: JSON.parse(r.facts) as Projects.ContentFacts,
          },
    creator: person(r.creator),
    position: r.position,
    archivedAt: r.archived_at,
    createdAt: r.created_at,
    updatedAt: r.updated_at,
    movedAt: r.moved_at,
  };
}

const ITEM_COLUMNS =
  "item_id, content_type, facts, position, archived_at, creator, created_at, updated_at, moved_at";

const archivedWhere = (a: Projects.Archived): string =>
  a === "all"
    ? "1"
    : a === "yes"
      ? "archived_at IS NOT NULL"
      : "archived_at IS NULL";

/**
 * Every item not archived, with its values, in order: a view's grid filters, groups, sorts and sums
 * them in the object (projects-grid.ts). Read whole once while the object is awake (see Kept), at
 * open items × (1 + values set) rows, then kept current by the writes; after that, no rows.
 */
function selectLiveItems(sql: SqlStorage): Projects.ItemVal[] {
  const k = keptOf(sql);
  if (k.live === undefined) {
    k.live = new Map(readLiveItems(sql).map((i) => [i.itemId, i]));
    k.order = undefined;
  }
  if (k.order === undefined) k.order = [...k.live.values()].sort(inOrder);
  return [...k.order];
}

/** The Project's order: position, then id. */
const inOrder = (a: Projects.ItemVal, b: Projects.ItemVal): number =>
  a.position === b.position ? a.itemId - b.itemId : a.position - b.position;

/**
 * The read behind the kept open items: each open item down items_open, in order, with its values on
 * item_values' key. Rows: 2 an item (its row, and the key's step past its last value) plus 1 a value.
 * Two reads, items then values, would read each item a third time.
 */
function readLiveItems(sql: SqlStorage): Projects.ItemVal[] {
  const items: Projects.ItemVal[] = [];
  const read = valueReader(sql);
  let at: { row: ItemRow; values: Projects.ItemValue[] } | undefined;
  const done = (): void => {
    if (at !== undefined)
      items.push({ ...itemOfRow(at.row), values: at.values });
  };
  for (const r of sql.exec<
    ItemRow & {
      field_id: number | null;
      kind: ValueRow["kind"] | null;
      text: string | null;
      number: number | null;
    }
  >(
    "SELECT i.item_id, i.content_type, i.facts, i.position, i.archived_at, i.creator, i.created_at, i.updated_at, i.moved_at, " +
      "v.field_id, v.kind, v.text, v.number " +
      "FROM items i LEFT JOIN item_values v ON v.item_id = i.item_id " +
      "WHERE i.archived_at IS NULL ORDER BY i.position, i.item_id",
  )) {
    if (at?.row.item_id !== r.item_id) {
      done();
      at = { row: r, values: [] };
    }
    if (r.field_id === null || r.kind === null) continue;
    const value = read({
      item_id: r.item_id,
      field_id: r.field_id,
      kind: r.kind,
      text: r.text,
      number: r.number,
    });
    if (value !== undefined) at.values.push(value);
  }
  done();
  return items;
}

/**
 * The repositories of its items, archived or not (drafts have none): a skip down items_content, one
 * entry a repository. At most one more than a standing call takes, so a caller can tell there are more.
 */
function selectRepos(sql: SqlStorage): number[] {
  return sql
    .exec<{ repo_id: number }>(
      "WITH RECURSIVE r(repo_id) AS (" +
        "SELECT min(repo_id) FROM items WHERE repo_id IS NOT NULL " +
        "UNION ALL SELECT (SELECT min(repo_id) FROM items WHERE repo_id IS NOT NULL AND repo_id > r.repo_id) " +
        "FROM r WHERE r.repo_id IS NOT NULL LIMIT ?" +
        ") SELECT repo_id FROM r WHERE repo_id IS NOT NULL",
      Projects.MAX_STANDING_REPOS + 1,
    )
    .toArray()
    .map((r) => r.repo_id);
}

/** Whether open_values holds every open item for the field: one row read. */
const openValuesFilled = (sql: SqlStorage, fieldId: number): boolean =>
  sql
    .exec(
      "SELECT 1 FROM open_fields WHERE field_id = ? AND state = 'filled'",
      fieldId,
    )
    .toArray().length > 0;

/** A column holding open items: how many, and the stored values its items are under. */
interface OpenColumn {
  readonly count: number;
  readonly held: readonly string[];
}

/**
 * A filled field's columns that hold an open item, by option or iteration id, "" for the items with
 * none: a count read for each. A removed option's or iteration's items are in "", where they're
 * going (fillOpenValues): until then, its value is one more of that column's `held`.
 */
function openColumns(
  sql: SqlStorage,
  fieldId: number,
): Map<string, OpenColumn> {
  const choices = choicesOf(sql, fieldId);
  const held = sql
    .exec<{ value: string; n: number }>(
      "SELECT value, n FROM open_value_counts WHERE field_id = ?",
      fieldId,
    )
    .toArray()
    .filter((c) => c.n > 0);
  return new Map(
    [...Map.groupBy(held, (c) => (choices.has(c.value) ? c.value : ""))].map(
      ([value, parts]) => [
        value,
        {
          count: parts.reduce((n, c) => n + c.n, 0),
          held: parts.map((c) => c.value),
        },
      ],
    ),
  );
}

/**
 * A page of each of `columns` in the Project's order, `first` items past `after`: a seek down
 * open_values for each value it holds. Rows: the pages', and their items' and values', whatever the
 * Project's size.
 */
function selectOpenPages(
  sql: SqlStorage,
  fieldId: number,
  columns: ReadonlyMap<string, OpenColumn>,
  first: number,
  after?: { readonly position: number; readonly itemId: number },
): Map<
  string,
  { readonly items: readonly Projects.ItemVal[]; readonly more: boolean }
> {
  const pages = [...columns].map(([value, c]) => {
    const places = c.held
      .flatMap((v) =>
        sql
          .exec<{ position: number; item_id: number }>(
            "SELECT position, item_id FROM open_values WHERE field_id = ? AND value = ?" +
              (after === undefined ? "" : " AND (position, item_id) > (?, ?)") +
              " ORDER BY position, item_id LIMIT ?",
            fieldId,
            v,
            ...(after === undefined ? [] : [after.position, after.itemId]),
            first + 1,
          )
          .toArray(),
      )
      .sort((a, b) =>
        a.position === b.position
          ? a.item_id - b.item_id
          : a.position - b.position,
      );
    return {
      value,
      ids: places.slice(0, first).map((x) => x.item_id),
      more: places.length > first,
    };
  });
  const items = new Map(
    itemsOf(
      sql,
      sql
        .exec<ItemRow>(
          "SELECT " +
            ITEM_COLUMNS +
            " FROM items WHERE item_id IN (SELECT value FROM json_each(?))",
          JSON.stringify(pages.flatMap((x) => x.ids)),
        )
        .toArray(),
    ).map((i) => [i.itemId, i]),
  );
  return new Map(
    pages.map(({ value, ids, more }) => [
      value,
      { items: ids.flatMap((id) => items.get(id) ?? []), more },
    ]),
  );
}

/** A page of items in their order, after the cursor (`<position>:<itemId>`). */
function selectItems(
  sql: SqlStorage,
  q: {
    readonly archived: Projects.Archived;
    readonly first: number;
    readonly after:
      | { readonly position: number; readonly itemId: number }
      | undefined;
  },
): {
  readonly items: Projects.ItemVal[];
  readonly total: number;
  readonly more: boolean;
} {
  const where = archivedWhere(q.archived);
  // Down items_open, items_archived_order or items_position, from the cursor's place: a range seek,
  // so a later page reads no more than the first.
  const rows = (
    q.after === undefined
      ? sql.exec<ItemRow>(
          "SELECT " +
            ITEM_COLUMNS +
            " FROM items WHERE " +
            where +
            " ORDER BY position, item_id LIMIT ?",
          q.first + 1,
        )
      : sql.exec<ItemRow>(
          "SELECT " +
            ITEM_COLUMNS +
            " FROM items WHERE " +
            where +
            " AND (position, item_id) > (?, ?) ORDER BY position, item_id LIMIT ?",
          q.after.position,
          q.after.itemId,
          q.first + 1,
        )
  ).toArray();
  // Kept on the Project's row (migration 0011): counting here would read every item.
  const total =
    q.archived === "no"
      ? countOpenItems(sql)
      : q.archived === "all"
        ? countItems(sql)
        : countItems(sql) - countOpenItems(sql);
  return {
    items: itemsOf(sql, rows.slice(0, q.first)),
    total,
    more: rows.length > q.first,
  };
}

/** Which issue or pull request each of `itemIds` is; a draft, or no item, is left out. */
function selectContentRefs(
  sql: SqlStorage,
  itemIds: readonly number[],
): {
  readonly itemId: number;
  readonly repoId: number;
  readonly number: number;
}[] {
  return sql
    .exec<{ itemId: number; repoId: number; number: number }>(
      "SELECT item_id AS itemId, repo_id AS repoId, number FROM items " +
        "WHERE item_id IN (SELECT value FROM json_each(?)) AND repo_id IS NOT NULL",
      JSON.stringify(itemIds),
    )
    .toArray();
}

/**
 * Which of one repository's `numbers` are items here, archived or not, ascending: each found on
 * items_content, so only the ones that are items are read. `numbers` is at most a batch's (the caller
 * bounds it), bound one placeholder each: json_each would read every number asked as a row.
 */
function selectContained(
  sql: SqlStorage,
  repoId: number,
  numbers: readonly number[],
): number[] {
  if (numbers.length === 0) return [];
  return sql
    .exec<{ number: number }>(
      "SELECT number FROM items WHERE repo_id = ? AND number IN (" +
        numbers.map(() => "?").join(", ") +
        ")",
      repoId,
      ...numbers,
    )
    .toArray()
    .map((r) => r.number)
    .sort((a, b) => a - b);
}

/**
 * The repositories of the archived items (drafts have none), at most one more than one standing call
 * takes, so a caller can tell there are more: which of them a caller reads is asked before a search. A skip down items_archived_repo, one
 * entry a repository, in repository order: grouping every archived item would read them all, and
 * sort them besides.
 */
function selectArchivedRepos(sql: SqlStorage): number[] {
  return sql
    .exec<{ repo_id: number }>(
      "WITH RECURSIVE r(repo_id) AS (" +
        "SELECT min(repo_id) FROM items WHERE archived_at IS NOT NULL AND repo_id IS NOT NULL " +
        "UNION ALL SELECT (SELECT min(repo_id) FROM items WHERE archived_at IS NOT NULL AND repo_id IS NOT NULL AND repo_id > r.repo_id) " +
        "FROM r WHERE r.repo_id IS NOT NULL LIMIT ?" +
        ") SELECT repo_id FROM r WHERE repo_id IS NOT NULL",
      Projects.MAX_STANDING_REPOS + 1,
    )
    .toArray()
    .map((r) => r.repo_id);
}

/**
 * A page of the archived items, the latest archived first, after the cursor
 * (`<archivedAt>:<itemId>`). With words, only titles holding every one, and only of drafts and of
 * items in `readable`: a search, and its count, never says what an item the caller can't read is called.
 */
function selectArchived(
  sql: SqlStorage,
  q: {
    readonly words: readonly string[];
    readonly readable: readonly number[];
    readonly first: number;
    readonly after:
      | { readonly position: number; readonly itemId: number }
      | undefined;
  },
): {
  readonly items: Projects.ItemVal[];
  readonly total: number;
  readonly more: boolean;
} {
  const where =
    q.words.length === 0
      ? "archived_at IS NOT NULL"
      : "archived_at IS NOT NULL" +
        " AND (repo_id IS NULL OR repo_id IN (SELECT value FROM json_each(?)))" +
        " AND NOT EXISTS (SELECT 1 FROM json_each(?) w WHERE instr(lower(items.title), lower(w.value)) = 0)";
  const bound =
    q.words.length === 0
      ? []
      : [JSON.stringify(q.readable), JSON.stringify(q.words)];
  const rows = sql
    .exec<ItemRow>(
      "SELECT " +
        ITEM_COLUMNS +
        " FROM items WHERE " +
        where +
        (q.after === undefined ? "" : " AND (archived_at, item_id) < (?, ?)") +
        " ORDER BY archived_at DESC, item_id DESC LIMIT ?",
      ...bound,
      ...(q.after === undefined ? [] : [q.after.position, q.after.itemId]),
      q.first + 1,
    )
    .toArray();
  const total =
    sql
      .exec<{ n: number }>(
        "SELECT count(*) AS n FROM items WHERE " + where,
        ...bound,
      )
      .toArray()[0]?.n ?? 0;
  return {
    items: itemsOf(sql, rows.slice(0, q.first)),
    total,
    more: rows.length > q.first,
  };
}

/** The items of these ids that are here, with their values. */
function selectItemsById(
  sql: SqlStorage,
  ids: readonly number[],
): Projects.ItemVal[] {
  return itemsOf(
    sql,
    sql
      .exec<ItemRow>(
        "SELECT " +
          ITEM_COLUMNS +
          " FROM items WHERE item_id IN (SELECT value FROM json_each(?))",
        JSON.stringify(ids),
      )
      .toArray()
      // In order here: no index gives these rows in it, and a sort's would read each twice.
      .sort((a, b) =>
        a.position === b.position
          ? a.item_id - b.item_id
          : a.position - b.position,
      ),
  );
}

/** An item's own row, less its values: one row, where selectItem reads its values too. */
function selectItemRow(
  sql: SqlStorage,
  itemId: number,
): Omit<Projects.ItemVal, "values"> | undefined {
  const [row] = sql
    .exec<ItemRow>(
      "SELECT " + ITEM_COLUMNS + " FROM items WHERE item_id = ?",
      itemId,
    )
    .toArray();
  return row === undefined ? undefined : itemOfRow(row);
}

/** A value as setValue stores it, as selectItem reads it back. */
function storedValue(
  fieldId: number,
  stored:
    | { readonly kind: "number"; readonly number: number }
    | {
        readonly kind: "text" | "date" | "option" | "options" | "iteration";
        readonly text: string;
      },
): Projects.ItemValue {
  return stored.kind === "number"
    ? valueOf({
        item_id: 0,
        field_id: fieldId,
        kind: "number",
        text: null,
        number: stored.number,
      })
    : valueOf({
        item_id: 0,
        field_id: fieldId,
        kind: stored.kind,
        text: stored.text,
        number: null,
      });
}

function selectItem(
  sql: SqlStorage,
  itemId: number,
): Projects.ItemVal | undefined {
  return itemsOf(
    sql,
    sql
      .exec<ItemRow>(
        "SELECT " + ITEM_COLUMNS + " FROM items WHERE item_id = ?",
        itemId,
      )
      .toArray(),
  )[0];
}

/** An item without its values. */
function selectItemAlone(
  sql: SqlStorage,
  itemId: number,
): ItemAlone | undefined {
  const row = sql
    .exec<ItemRow>(
      "SELECT " + ITEM_COLUMNS + " FROM items WHERE item_id = ?",
      itemId,
    )
    .toArray()[0];
  return row === undefined ? undefined : itemOfRow(row);
}

/** The first `limit` drafts not archived, in their order: what a copy takes. */
function selectDrafts(sql: SqlStorage, limit: number): Projects.ItemVal[] {
  return itemsOf(
    sql,
    sql
      .exec<ItemRow>(
        "SELECT " +
          ITEM_COLUMNS +
          " FROM items WHERE content_type = 'DraftIssue' AND archived_at IS NULL ORDER BY position, item_id LIMIT ?",
        limit,
      )
      .toArray(),
  );
}

/** The item an issue or pull request already is here, if any. */
function itemOfContent(
  sql: SqlStorage,
  repoId: number,
  number: number,
): number | undefined {
  return sql
    .exec<{ item_id: number }>(
      "SELECT item_id FROM items WHERE repo_id = ? AND number = ?",
      repoId,
      number,
    )
    .toArray()[0]?.item_id;
}

/**
 * The items of one repository's `numbers`, by number: one read, on items_content, of the ones that
 * are items. `numbers` is at most a batch's (the caller bounds it), one placeholder each.
 */
function itemsOfContent(
  sql: SqlStorage,
  repoId: number,
  numbers: readonly number[],
): Map<number, number> {
  if (numbers.length === 0) return new Map();
  return new Map(
    sql
      .exec<{ number: number; item_id: number }>(
        "SELECT number, item_id FROM items WHERE repo_id = ? AND number IN (" +
          numbers.map(() => "?").join(", ") +
          ")",
        repoId,
        ...numbers,
      )
      .toArray()
      .map((r) => [r.number, r.item_id]),
  );
}

/**
 * What's held of one repository's issues, by number after `after`: its items, and those kept of an issue
 * gone from it (deleted_items), with when each issue was made. `limit` at most, read from each.
 */
function selectHeld(
  sql: SqlStorage,
  repoId: number,
  after: number,
  limit: number,
): Projects.HeldAnswer["items"] {
  return sql
    .exec<{ number: number; itemId: number; createdAt: number }>(
      "SELECT number, itemId, createdAt FROM (SELECT number, item_id AS itemId, json_extract(facts, '$.createdAt') AS createdAt " +
        "FROM items WHERE repo_id = ?1 AND number > ?2 ORDER BY number LIMIT ?3) " +
        "UNION ALL SELECT number, itemId, createdAt FROM (SELECT number, json_extract(kept, '$.item.item_id') AS itemId, " +
        "json_extract(json_extract(kept, '$.item.facts'), '$.createdAt') AS createdAt FROM deleted_items " +
        "WHERE repo_id = ?1 AND number > ?2 AND kept IS NOT NULL ORDER BY number LIMIT ?3) ORDER BY number LIMIT ?3",
      repoId,
      after,
      limit,
    )
    .toArray();
}

/** When the issue that's an item here was made; undefined: it's not one. */
const itemMade = (
  sql: SqlStorage,
  repoId: number,
  number: number,
): number | undefined =>
  sql
    .exec<{ at: number }>(
      "SELECT json_extract(facts, '$.createdAt') AS at FROM items WHERE repo_id = ? AND number = ?",
      repoId,
      number,
    )
    .toArray()[0]?.at;

/** Its items, archived or not: kept on its row (migration 0011's triggers), one row read. */
function countItems(sql: SqlStorage): number {
  return (
    sql.exec<{ n: number }>("SELECT items_all AS n FROM project").toArray()[0]
      ?.n ?? 0
  );
}

/** Its items not archived (GitHub's items totalCount by default): kept on its row, one row read. */
function countOpenItems(sql: SqlStorage): number {
  return (
    sql.exec<{ n: number }>("SELECT items_open AS n FROM project").toArray()[0]
      ?.n ?? 0
  );
}

/** The next item id, given out once (migration 0002). */
/** `count` new items' ids at once, in order: one write, however many a batch adds. */
function takeItemIds(sql: SqlStorage, count: number): number[] {
  if (count === 0) return [];
  const [row] = sql
    .exec<{ last: number }>(
      "UPDATE item_ids SET last = last + ? WHERE one = 1 RETURNING last",
      count,
    )
    .toArray();
  if (row === undefined) throw new Error("item_ids has no row");
  return Array.from({ length: count }, (_, i) => row.last - count + 1 + i);
}

function takeItemId(sql: SqlStorage): number {
  const [row] = sql
    .exec<{ last: number }>(
      "UPDATE item_ids SET last = last + 1 WHERE one = 1 RETURNING last",
    )
    .toArray();
  if (row === undefined) throw new Error("item_ids has no row");
  return row.last;
}

/** A new item, last in order: `itemId` from takeItemId. */
function insertItem(
  sql: SqlStorage,
  itemId: number,
  c: Projects.StoredContent,
  creator: Projects.ProjectPerson,
  at: number,
): number {
  const facts = c.type === "DraftIssue" ? c.draft : c.facts;
  const [row] = sql
    .exec<{ item_id: number; position: number }>(
      "INSERT INTO items (item_id, content_type, repo_id, number, facts, title, position, creator, created_at, updated_at) " +
        "VALUES (?, ?, ?, ?, ?, ?, (SELECT coalesce(max(position), 0) + 1 FROM items), ?, ?, ?) RETURNING item_id, position",
      itemId,
      c.type,
      c.type === "DraftIssue" ? null : c.facts.repoId,
      c.type === "DraftIssue" ? null : c.facts.number,
      JSON.stringify(facts),
      facts.title,
      JSON.stringify(creator),
      at,
      at,
    )
    .toArray();
  if (row === undefined) throw new Error("item insert returned no row");
  const state = Projects.itemStateOf(c);
  sql.exec(
    "INSERT INTO item_states (item_id, at, state, was, logged) VALUES (?, ?, ?, NULL, 1)",
    row.item_id,
    logChange(sql, at, state, null, false),
    state,
  );
  const stored: ItemRow = {
    item_id: row.item_id,
    content_type: c.type,
    facts: JSON.stringify(facts),
    position: row.position,
    archived_at: null,
    creator: JSON.stringify(creator),
    created_at: at,
    updated_at: at,
    moved_at: null,
  };
  liveChanged(sql, row.item_id, () => ({ ...itemOfRow(stored), values: [] }));
  return row.item_id;
}

/**
 * The item's state now, kept as a change when it differs from the last one kept: the item's newest
 * row, read down its key. Two changes in one millisecond keep the later. One that closes or reopens
 * it moves the card; one closed state for another doesn't.
 */
function recordState(
  sql: SqlStorage,
  itemId: number,
  state: Projects.ItemState,
  at: number,
): void {
  const was = sql
    .exec<{ state: Projects.ItemState }>(
      "SELECT state FROM item_states WHERE item_id = ? ORDER BY at DESC LIMIT 1",
      itemId,
    )
    .toArray()[0]?.state;
  if (was === state) return;
  const [item] = sql
    .exec<{ archived_at: number | null }>(
      "SELECT archived_at FROM items WHERE item_id = ?",
      itemId,
    )
    .toArray();
  const removed = item !== undefined && item.archived_at !== null;
  // Kept at the time it's logged at, so the row and the log agree. A second change logged in the same
  // millisecond keeps the row's `was`: it reads as the two changes together, as the log sums them.
  sql.exec(
    "INSERT INTO item_states (item_id, at, state, was, logged) VALUES (?, ?, ?, ?, 1) " +
      "ON CONFLICT (item_id, at) DO UPDATE SET state = excluded.state",
    itemId,
    logChange(sql, at, state, was ?? null, removed),
    state,
    was ?? null,
  );
  if (was !== undefined && (was === "open") !== (state === "open"))
    itemMoved(sql, itemId, at);
}

/**
 * The card moved (ItemVal.movedAt). Not in the write that added it: the Status it's given there is
 * where it starts.
 */
function itemMoved(sql: SqlStorage, itemId: number, at: number): void {
  const moved = sql
    .exec(
      "UPDATE items SET moved_at = ? WHERE item_id = ? AND created_at <> ? RETURNING item_id",
      at,
      itemId,
      at,
    )
    .toArray();
  if (moved.length === 0) return;
  liveChanged(sql, itemId, (was) =>
    was === undefined ? was : { ...was, movedAt: at },
  );
}

/** The option an item's Status holds; null for none, or one that's been deleted. */
function statusHeld(
  sql: SqlStorage,
  itemId: number,
  fieldId: number,
): string | null {
  const [v] = sql
    .exec<ValueRow>(
      "SELECT item_id, field_id, kind, text, number FROM item_values WHERE item_id = ? AND field_id = ?",
      itemId,
      fieldId,
    )
    .toArray();
  const held = v === undefined ? undefined : valueReader(sql)(v);
  return held?.kind === "option" ? held.optionId : null;
}

/** A kept item's state change since the burn-up's start (selectStates). */
type StateRow = {
  item_id: number;
  at: number;
  state: Projects.ItemState;
  was: Projects.ItemState | null;
};

/**
 * The state changes after `since`, newest first, `limit` at most: down item_states_at, so the rows
 * read are the ones answered.
 */
function selectStates(
  sql: SqlStorage,
  since: number,
  limit: number,
): StateRow[] {
  return sql
    .exec<StateRow>(
      "SELECT item_id, at, state, was FROM item_states WHERE at > ? ORDER BY at DESC LIMIT ?",
      since,
      limit,
    )
    .toArray();
}

/**
 * The changes from before the log (logFrom) after `since`, newest first, `limit` at most: the
 * burn-up's walk from where the log begins back to the days before it, down item_states_at.
 */
function selectStatesBefore(
  sql: SqlStorage,
  since: number,
  before: number,
  limit: number,
): StateRow[] {
  return sql
    .exec<StateRow>(
      "SELECT item_id, at, state, was FROM item_states WHERE at > ? AND at < ? ORDER BY at DESC LIMIT ?",
      since,
      before,
      limit,
    )
    .toArray();
}

/**
 * How many changes from before the log fall after `since`, `limit` at most: whether a chart of every
 * item walks them all. Reads that many entries of item_states_at.
 */
function countStatesBefore(
  sql: SqlStorage,
  since: number,
  before: number,
  limit: number,
): number {
  return sql
    .exec<{ n: number }>(
      "SELECT count(*) AS n FROM (SELECT 1 FROM item_states WHERE at > ? AND at < ? ORDER BY at DESC LIMIT ?)",
      since,
      before,
      limit,
    )
    .one().n;
}

/** How much each state gained, or lost where it's less than 0. */
type StateCounts = Record<Projects.ItemState, number>;

const noCounts = (): StateCounts => ({
  open: 0,
  completed: 0,
  not_planned: 0,
  closed: 0,
});

/** A change from `was` (null: an add) to `state`, `sign` times over. */
function changeOf(
  state: Projects.ItemState,
  was: Projects.ItemState | null,
  sign: number,
): StateCounts {
  const c = noCounts();
  c[state] += sign;
  if (was !== null) c[was] -= sign;
  return c;
}

/** removed_tree's levels: level L sums by time / 16^L, so the top one holds every change till 2527. */
const TREE_FAN = 16;
const TREE_LEVELS = 11;
const TOP = TREE_LEVELS - 1;

/** A logged change taken out of the counts (or put back, negated) at its time. */
type TreeChange = { readonly at: number; readonly change: StateCounts };

/** The most rows a statement upserts: six values each, within a statement's 100. */
const TREE_CHUNK = 16;

/**
 * Adds the changes to removed_tree: a row a level each, summed first, so changes that share a level's
 * bucket write it once. Rows written: about one a change at the lowest levels, and fewer above.
 */
function addToTree(sql: SqlStorage, changes: readonly TreeChange[]): void {
  const rows = new Map<
    string,
    { level: number; bucket: number; n: StateCounts }
  >();
  for (const { at, change } of changes)
    for (
      let level = 0, span = 1;
      level < TREE_LEVELS;
      level += 1, span *= TREE_FAN
    ) {
      const bucket = Math.floor(at / span);
      const key = String(level) + ":" + String(bucket);
      const row = rows.get(key) ?? { level, bucket, n: noCounts() };
      row.n.open += change.open;
      row.n.completed += change.completed;
      row.n.not_planned += change.not_planned;
      row.n.closed += change.closed;
      rows.set(key, row);
    }
  const all = [...rows.values()];
  for (let k = 0; k < all.length; k += TREE_CHUNK) {
    const chunk = all.slice(k, k + TREE_CHUNK);
    sql.exec(
      "INSERT INTO removed_tree (level, bucket, open, completed, not_planned, closed) VALUES " +
        chunk.map(() => "(?, ?, ?, ?, ?, ?)").join(", ") +
        " ON CONFLICT (level, bucket) DO UPDATE SET open = open + excluded.open, completed = completed + excluded.completed, " +
        "not_planned = not_planned + excluded.not_planned, closed = closed + excluded.closed",
      ...chunk.flatMap((r) => [
        r.level,
        r.bucket,
        r.n.open,
        r.n.completed,
        r.n.not_planned,
        r.n.closed,
      ]),
    );
  }
}

/**
 * Logs a change of an item's state at `at`: state_log's row for its time, which is the last, gains it.
 * One of an item not counted (`removed`) goes into removed_tree too. Returns the time it's logged at:
 * `at`, or the last logged time where the clock reads earlier, so the log's times only grow.
 */
function logChange(
  sql: SqlStorage,
  at: number,
  state: Projects.ItemState,
  was: Projects.ItemState | null,
  removed: boolean,
): number {
  // The last row, by the key's max (a search: ORDER BY at DESC would plan as a scan).
  const [last] = sql
    .exec<{ at: number } & StateCounts>(
      "SELECT at, open, completed, not_planned, closed FROM state_log WHERE at = (SELECT max(at) FROM state_log)",
    )
    .toArray();
  const loggedAt = Math.max(at, last?.at ?? 0, 0);
  const change = changeOf(state, was, 1);
  // On conflict the row there is the last, so what the insert would have written is the sum.
  sql.exec(
    "INSERT INTO state_log (at, open, completed, not_planned, closed) VALUES (?, ?, ?, ?, ?) " +
      "ON CONFLICT (at) DO UPDATE SET open = excluded.open, completed = excluded.completed, " +
      "not_planned = excluded.not_planned, closed = excluded.closed",
    loggedAt,
    (last?.open ?? 0) + change.open,
    (last?.completed ?? 0) + change.completed,
    (last?.not_planned ?? 0) + change.not_planned,
    (last?.closed ?? 0) + change.closed,
  );
  if (removed) addToTree(sql, [{ at: loggedAt, change }]);
  return loggedAt;
}

/**
 * An item's logged changes, to take it out of the counts (`sign` 1: archived or deleted) or put it
 * back (-1: restored) through addToTree. Rows read: its changes.
 */
function loggedChanges(
  sql: SqlStorage,
  itemId: number,
  sign: 1 | -1,
): TreeChange[] {
  return sql
    .exec<{
      at: number;
      state: Projects.ItemState;
      was: Projects.ItemState | null;
    }>(
      "SELECT at, state, was FROM item_states WHERE item_id = ? AND logged = 1",
      itemId,
    )
    .toArray()
    .map((r) => ({ at: r.at, change: changeOf(r.state, r.was, sign) }));
}

/** When the log begins: its first change's time; undefined before any change is logged. */
function logFrom(sql: SqlStorage): number | undefined {
  return (
    sql.exec<{ at: number | null }>("SELECT min(at) AS at FROM state_log").one()
      .at ?? undefined
  );
}

/** The log's row for a time: the last at or before it; none before the log. */
function loggedBy(sql: SqlStorage, t: number): StateCounts {
  const [row] = sql
    .exec<StateCounts>(
      "SELECT open, completed, not_planned, closed FROM state_log WHERE at <= ? ORDER BY at DESC LIMIT 1",
      t,
    )
    .toArray();
  return row === undefined ? noCounts() : { ...row };
}

type SumRow = {
  open: number | null;
  completed: number | null;
  not_planned: number | null;
  closed: number | null;
};

const SUMS =
  "SELECT sum(open) AS open, sum(completed) AS completed, sum(not_planned) AS not_planned, sum(closed) AS closed FROM removed_tree WHERE ";

const summed = (row: SumRow | undefined): StateCounts => ({
  open: row?.open ?? 0,
  completed: row?.completed ?? 0,
  not_planned: row?.not_planned ?? 0,
  closed: row?.closed ?? 0,
});

/**
 * removed_tree's sum of the changes logged at or before `t`: at each level, the buckets before t's
 * own under the same parent (and at level 0, t's own). At most 166 rows, one range a level.
 */
function removedBy(sql: SqlStorage, t: number): StateCounts {
  if (t < 0) return noCounts();
  const ranges: number[] = [];
  for (
    let level = 0, span = 1;
    level < TREE_LEVELS;
    level += 1, span *= TREE_FAN
  ) {
    const own = Math.floor(t / span);
    const first = level === TOP ? 0 : Math.floor(own / TREE_FAN) * TREE_FAN;
    const last = level === 0 ? own : own - 1;
    if (last >= first) ranges.push(level, first, last);
  }
  const [row] = sql
    .exec<SumRow>(
      SUMS +
        Array.from(
          { length: ranges.length / 3 },
          () => "(level = ? AND bucket BETWEEN ? AND ?)",
        ).join(" OR "),
      ...ranges,
    )
    .toArray();
  return summed(row);
}

/**
 * For each time, what the changes after it did to the items counted now: every change logged since,
 * less those of the items not counted. What a state held then is what it holds now less this. Exact
 * for any time; before the log (logFrom) it's every logged change, and the walk reads the rest. Rows
 * read: the log's row and at most 166 of removed_tree's a time, and the log's last and its top level once.
 */
function changesAfter(
  sql: SqlStorage,
  times: readonly number[],
): StateCounts[] {
  const logged = loggedBy(sql, Number.MAX_SAFE_INTEGER);
  const removed = summed(
    sql.exec<SumRow>(SUMS + "level = ?", TOP).toArray()[0],
  );
  return times.map((t) => {
    const l = loggedBy(sql, t);
    const r = removedBy(sql, t);
    return {
      open: logged.open - l.open - (removed.open - r.open),
      completed:
        logged.completed - l.completed - (removed.completed - r.completed),
      not_planned:
        logged.not_planned -
        l.not_planned -
        (removed.not_planned - r.not_planned),
      closed: logged.closed - l.closed - (removed.closed - r.closed),
    };
  });
}

/** When the Project began keeping its items' changes (migration 0018); null: from its start. */
function statesFrom(sql: SqlStorage): number | null {
  return (
    sql
      .exec<{ at: number | null }>("SELECT states_from AS at FROM project")
      .toArray()[0]?.at ?? null
  );
}

/** A kept item as its row reads after an UPDATE of its type, facts and time: as itemOfRow would give it. */
function restated(
  was: Projects.ItemVal,
  type: ItemRow["content_type"],
  facts: Projects.ContentFacts | Projects.DraftFacts,
  at: number,
): Projects.ItemVal {
  return {
    ...itemOfRow({
      item_id: was.itemId,
      content_type: type,
      facts: JSON.stringify(facts),
      position: was.position,
      archived_at: was.archivedAt,
      creator: JSON.stringify(was.creator),
      created_at: was.createdAt,
      updated_at: at,
      moved_at: was.movedAt,
    }),
    values: was.values,
  };
}

/** A draft become its issue (convert): the same item, its place and values kept, now the issue's. */
function convertItem(
  sql: SqlStorage,
  itemId: number,
  f: Projects.ContentFacts,
  at: number,
): void {
  sql.exec(
    "UPDATE items SET content_type = 'Issue', repo_id = ?, number = ?, facts = ?, title = ?, updated_at = ? " +
      "WHERE item_id = ? AND content_type = 'DraftIssue'",
    f.repoId,
    f.number,
    JSON.stringify(f),
    f.title,
    at,
    itemId,
  );
  recordState(
    sql,
    itemId,
    Projects.itemStateOf({ type: "Issue", facts: f }),
    at,
  );
  liveChanged(sql, itemId, (was) =>
    was?.content.type === "DraftIssue" ? restated(was, "Issue", f, at) : was,
  );
}

/** An issue's or pull request's facts, as told again. */
function setFacts(
  sql: SqlStorage,
  itemId: number,
  f: Projects.ContentFacts,
  at: number,
): void {
  sql.exec(
    "UPDATE items SET facts = ?, title = ?, updated_at = ? WHERE item_id = ?",
    JSON.stringify(f),
    f.title,
    at,
    itemId,
  );
  recordState(
    sql,
    itemId,
    Projects.itemStateOf({
      type: f.isPull ? "PullRequest" : "Issue",
      facts: f,
    }),
    at,
  );
  liveChanged(sql, itemId, (was) =>
    was === undefined || was.content.type === "Redacted"
      ? was
      : restated(was, was.content.type, f, at),
  );
}

function setDraft(
  sql: SqlStorage,
  itemId: number,
  d: Projects.DraftFacts,
  at: number,
): void {
  sql.exec(
    "UPDATE items SET facts = ?, title = ?, updated_at = ? WHERE item_id = ? AND content_type = 'DraftIssue'",
    JSON.stringify(d),
    d.title,
    at,
    itemId,
  );
  liveChanged(sql, itemId, (was) =>
    was?.content.type === "DraftIssue"
      ? restated(was, "DraftIssue", d, at)
      : was,
  );
}

/**
 * An item archived (`archivedAt`) or restored (null). Its logged changes go into `tree`, or come out,
 * for the caller to write once for all it archives (addToTree), so the levels they share are written once.
 */
function setArchived(
  sql: SqlStorage,
  itemId: number,
  archivedAt: number | null,
  at: number,
  tree: TreeChange[],
): void {
  const [had] = sql
    .exec<{ archived_at: number | null }>(
      "SELECT archived_at FROM items WHERE item_id = ?",
      itemId,
    )
    .toArray();
  sql.exec(
    "UPDATE items SET archived_at = ?, updated_at = ? WHERE item_id = ?",
    archivedAt,
    at,
    itemId,
  );
  if (had !== undefined && (had.archived_at !== null) !== (archivedAt !== null))
    tree.push(...loggedChanges(sql, itemId, archivedAt !== null ? 1 : -1));
  liveChanged(sql, itemId, (was) => {
    if (archivedAt !== null) return undefined;
    if (was !== undefined) return { ...was, updatedAt: at };
    // Back from the archive: its row and values, read by its id (only while the copy is kept).
    return readBack(sql, itemId);
  });
}

function touchItem(sql: SqlStorage, itemId: number, at: number): void {
  sql.exec("UPDATE items SET updated_at = ? WHERE item_id = ?", at, itemId);
  liveChanged(sql, itemId, (was) =>
    was === undefined ? was : { ...was, updatedAt: at },
  );
}

/** The least room between two items that a move halves. */
const MIN_GAP = 1e-9;
/** The items a respread takes first; each wider window is twice the last. */
const RESPREAD_ITEMS = 128;
/** The room each item must get in the first window; it rises to 1 as the window reaches them all. */
const RESPREAD_ROOM = 2 ** -20;

/**
 * Makes room around position `at`, where `moving` is about to go: the items nearest it are spread
 * evenly over the span they hold, in the same order. The window doubles until each item in it gets
 * enough room, and wider windows must give more, so a spot that keeps filling is spread wider and
 * less often (list labeling). The last window is every item, numbered from 1.
 */
function respread(sql: SqlStorage, moving: number, at: number): void {
  type Place = { item_id: number; position: number };
  const levels = Math.max(
    1,
    Math.ceil(Math.log2(Math.max(1, countItems(sql)) / RESPREAD_ITEMS)),
  );
  for (let level = 0; ; level++) {
    const side = (RESPREAD_ITEMS * 2 ** level) / 2;
    // One past the window on each side: the neighbor that bounds its span, if there is one.
    const below = sql
      .exec<Place>(
        "SELECT item_id, position FROM items WHERE position <= ? AND item_id != ? ORDER BY position DESC, item_id DESC LIMIT ?",
        at,
        moving,
        side + 1,
      )
      .toArray();
    const above = sql
      .exec<Place>(
        "SELECT item_id, position FROM items WHERE position > ? AND item_id != ? ORDER BY position, item_id LIMIT ?",
        at,
        moving,
        side + 1,
      )
      .toArray();
    const from = below.length > side ? below.pop()?.position : undefined;
    const to = above.length > side ? above.pop()?.position : undefined;
    const window = [...below.reverse(), ...above];
    const whole = from === undefined && to === undefined;
    // With an open end there's always room: a whole step for each item.
    const room =
      from !== undefined && to !== undefined
        ? (to - from) / (window.length + 1)
        : 1;
    if (!whole && room < RESPREAD_ROOM ** Math.max(0, 1 - level / levels))
      continue;
    const start =
      from ?? (to === undefined ? 0 : to - room * (window.length + 1));
    window.forEach((w, i) => {
      const position = start + room * (i + 1);
      if (position === w.position) return;
      sql.exec(
        "UPDATE items SET position = ? WHERE item_id = ?",
        position,
        w.item_id,
      );
      liveChanged(sql, w.item_id, (was) =>
        was === undefined ? was : { ...was, position },
      );
    });
    return;
  }
}

/** The most items a fill, or rows a clear, takes at a time. */
const OPEN_VALUES_PAGE = 500;

/** Whether anything is left to fill or clear: at most one row read of each. */
const openValuesPending = (sql: SqlStorage): boolean =>
  sql.exec("SELECT 1 FROM open_fields WHERE " + PENDING + " LIMIT 1").toArray()
    .length > 0 ||
  sql.exec("SELECT 1 FROM stale_options LIMIT 1").toArray().length > 0;

/** A page of a deleted field's open_values deleted; whether it was a full one. */
function clearRows(sql: SqlStorage, fieldId: number): boolean {
  const rows = sql
    .exec<{ value: string; position: number; item_id: number }>(
      "SELECT value, position, item_id FROM open_values WHERE field_id = ? LIMIT ?",
      fieldId,
      OPEN_VALUES_PAGE,
    )
    .toArray();
  for (const r of rows)
    sql.exec(
      "DELETE FROM open_values WHERE field_id = ? AND value = ? AND position = ? AND item_id = ?",
      fieldId,
      r.value,
      r.position,
      r.item_id,
    );
  return rows.length === OPEN_VALUES_PAGE;
}

/**
 * A page of a field's item_values past rowid `after`, those not naming one of `has` deleted; whether
 * it was a full one, and then `stale_after` is its end. A value set meanwhile names one of `has`.
 */
function clearValues(
  sql: SqlStorage,
  fieldId: number,
  after: number,
  has: ReadonlySet<string>,
): boolean {
  const rows = sql
    .exec<{ id: number; text: string | null }>(
      "SELECT rowid AS id, text FROM item_values WHERE field_id = ? AND rowid > ? ORDER BY rowid LIMIT ?",
      fieldId,
      after,
      OPEN_VALUES_PAGE,
    )
    .toArray();
  for (const r of rows)
    if (!has.has(r.text ?? ""))
      sql.exec("DELETE FROM item_values WHERE rowid = ?", r.id);
  const last = rows.at(-1)?.id;
  if (rows.length < OPEN_VALUES_PAGE || last === undefined) return false;
  sql.exec(
    "UPDATE open_fields SET stale_after = ? WHERE field_id = ?",
    last,
    fieldId,
  );
  return true;
}

/**
 * A page of one multi-select field's values written again without the options it no longer has, or
 * deleted when none is left. A value set meanwhile names only options it has.
 */
function clearOptions(sql: SqlStorage): void {
  const [f] = sql
    .exec<{ field_id: number; after: number }>(
      "SELECT field_id, after FROM stale_options ORDER BY field_id LIMIT 1",
    )
    .toArray();
  if (f === undefined) return;
  const has = choicesOf(sql, f.field_id);
  const rows = sql
    .exec<{ id: number; text: string }>(
      "SELECT rowid AS id, text FROM item_values WHERE field_id = ? AND rowid > ? ORDER BY rowid LIMIT ?",
      f.field_id,
      f.after,
      OPEN_VALUES_PAGE,
    )
    .toArray();
  for (const r of rows) {
    const ids = JSON.parse(r.text) as string[];
    const left = ids.filter((id) => has.has(id));
    if (left.length === ids.length) continue;
    if (left.length === 0)
      sql.exec("DELETE FROM item_values WHERE rowid = ?", r.id);
    else
      sql.exec(
        "UPDATE item_values SET text = ? WHERE rowid = ?",
        JSON.stringify(left),
        r.id,
      );
  }
  const last = rows.at(-1)?.id;
  if (rows.length < OPEN_VALUES_PAGE || last === undefined)
    sql.exec("DELETE FROM stale_options WHERE field_id = ?", f.field_id);
  else
    sql.exec(
      "UPDATE stale_options SET after = ? WHERE field_id = ?",
      last,
      f.field_id,
    );
}

/**
 * What a field being cleared is by now: `columns` for one restored whose open_values are filled in again,
 * `kept` for one whose values stay, deleted and restorable or restored, and `gone` for one gone for good.
 */
function standing(
  sql: SqlStorage,
  fieldId: number,
): "columns" | "kept" | "gone" {
  const [row] = sql
    .exec<{ data_type: string; live: number }>(
      "SELECT data_type, 1 AS live FROM fields WHERE field_id = ? " +
        "UNION ALL SELECT data_type, 0 FROM deleted_fields WHERE field_id = ?",
      fieldId,
      fieldId,
    )
    .toArray();
  if (row === undefined) return "gone";
  return row.live === 1 &&
    (row.data_type === "SINGLE_SELECT" || row.data_type === "ITERATION")
    ? "columns"
    : "kept";
}

/** The items kept for deleted issues that a pass takes a field's value out of. */
const KEPT_PAGE = 100;

/** A page of the items kept for deleted issues, without the value each had of a field; whether it was full. */
function clearKept(sql: SqlStorage, fieldId: number): boolean {
  const rows = sql
    .exec<{ repo_id: number; number: number; kept: string }>(
      "SELECT repo_id, number, kept FROM deleted_items WHERE kept IS NOT NULL AND EXISTS " +
        "(SELECT 1 FROM json_each(kept, '$.values') WHERE json_extract(value, '$.field_id') = ?) LIMIT ?",
      fieldId,
      KEPT_PAGE,
    )
    .toArray();
  for (const r of rows) {
    // Written only by setAside.
    const kept = JSON.parse(r.kept) as KeptItem;
    sql.exec(
      "UPDATE deleted_items SET kept = ? WHERE repo_id = ? AND number = ?",
      JSON.stringify({
        ...kept,
        values: kept.values.filter((v) => v.field_id !== fieldId),
      }),
      r.repo_id,
      r.number,
    );
  }
  return rows.length === KEPT_PAGE;
}

/**
 * One page of what one field has left: its open_values filled in from the items, the values naming a
 * removed option or iteration deleted, or, for a deleted field, its open_values, and its values too
 * once nothing can restore it. A write between pages
 * keeps the rows already there (migration 0017's triggers), and the fill adds only those missing,
 * from the values as they now stand.
 */
function fillOpenValues(sql: SqlStorage): void {
  const [f] = sql
    .exec<{
      field_id: number;
      state: "filling" | "filled" | "clearing";
      after: number;
      stale_after: number | null;
    }>(
      "SELECT field_id, state, after, stale_after FROM open_fields WHERE " +
        PENDING +
        " ORDER BY field_id LIMIT 1",
    )
    .toArray();
  if (f === undefined) {
    clearOptions(sql);
    return;
  }
  if (f.state === "clearing") {
    // Its rows here first: a value deleted after them has none to move.
    if (clearRows(sql, f.field_id)) return;
    const is = standing(sql, f.field_id);
    if (is === "gone") {
      if (clearValues(sql, f.field_id, f.stale_after ?? 0, new Set())) return;
      if (clearKept(sql, f.field_id)) return;
      sql.exec("DELETE FROM field_iterations WHERE field_id = ?", f.field_id);
    }
    sql.exec("DELETE FROM open_value_counts WHERE field_id = ?", f.field_id);
    if (is === "columns")
      // Restored meanwhile: its values are checked, then filled in, from the start.
      sql.exec(
        "UPDATE open_fields SET state = 'filling', after = 0, stale_after = 0 WHERE field_id = ?",
        f.field_id,
      );
    else sql.exec("DELETE FROM open_fields WHERE field_id = ?", f.field_id);
    return;
  }
  if (f.stale_after !== null) {
    const has = choicesOf(sql, f.field_id);
    if (!clearValues(sql, f.field_id, f.stale_after, has)) {
      sql.exec(
        "UPDATE open_fields SET stale_after = NULL WHERE field_id = ?",
        f.field_id,
      );
      // The removed choices' counts, at 0 now.
      sql.exec(
        "DELETE FROM open_value_counts WHERE field_id = ? AND n = 0",
        f.field_id,
      );
    }
    return;
  }
  const ids = sql
    .exec<{ item_id: number }>(
      "SELECT item_id FROM items WHERE item_id > ? ORDER BY item_id LIMIT ?",
      f.after,
      OPEN_VALUES_PAGE,
    )
    .toArray();
  const last = ids.at(-1)?.item_id;
  if (last !== undefined)
    sql.exec(
      "INSERT OR IGNORE INTO open_values (field_id, value, position, item_id) " +
        "SELECT ?, coalesce(v.text, ''), i.position, i.item_id FROM items i " +
        "LEFT JOIN item_values v ON v.item_id = i.item_id AND v.field_id = ? " +
        "WHERE i.item_id > ? AND i.item_id <= ? AND i.archived_at IS NULL",
      f.field_id,
      f.field_id,
      f.after,
      last,
    );
  sql.exec(
    "UPDATE open_fields SET state = ?, after = ? WHERE field_id = ?",
    ids.length < OPEN_VALUES_PAGE ? "filled" : "filling",
    last ?? f.after,
    f.field_id,
  );
}

/**
 * The item moves to just after `afterId`, or to the top for undefined: halfway between its new
 * neighbors. When the gap is gone (after some thirty halvings in one place), the items around it are
 * spread out first (respread).
 */
function moveItem(
  sql: SqlStorage,
  itemId: number,
  afterId: number | undefined,
): void {
  const neighbors = (): { lo: number; hi: number } => {
    if (afterId === undefined) {
      const first =
        sql
          .exec<{ p: number | null }>(
            "SELECT min(position) AS p FROM items WHERE item_id != ?",
            itemId,
          )
          .toArray()[0]?.p ?? null;
      return { lo: (first ?? 1) - 1, hi: first ?? 1 };
    }
    const lo =
      sql
        .exec<{ position: number }>(
          "SELECT position FROM items WHERE item_id = ?",
          afterId,
        )
        .toArray()[0]?.position ?? 0;
    const hi =
      sql
        .exec<{ position: number }>(
          "SELECT position FROM items WHERE (position, item_id) > (?, ?) AND item_id != ? ORDER BY position, item_id LIMIT 1",
          lo,
          afterId,
          itemId,
        )
        .toArray()[0]?.position ?? lo + 2;
    return { lo, hi };
  };
  let { lo, hi } = neighbors();
  if (!(hi - lo > MIN_GAP)) {
    respread(sql, itemId, lo);
    ({ lo, hi } = neighbors());
  }
  const position = (lo + hi) / 2;
  sql.exec("UPDATE items SET position = ? WHERE item_id = ?", position, itemId);
  liveChanged(sql, itemId, (was) =>
    was === undefined ? was : { ...was, position },
  );
}

/**
 * The item just before `item` (at its position) in the Project's order; null when it's first. One
 * step back down items_position from the item's own place: a join comparing every item with it read
 * them all.
 */
function itemBefore(
  sql: SqlStorage,
  item: { readonly itemId: number; readonly position: number },
): number | null {
  return (
    sql
      .exec<{ item_id: number }>(
        "SELECT item_id FROM items WHERE (position, item_id) < (?, ?) ORDER BY position DESC, item_id DESC LIMIT 1",
        item.position,
        item.itemId,
      )
      .toArray()[0]?.item_id ?? null
  );
}

/** As itemBefore, from the item's place as it is now: a write that moves several changes the others'. */
function itemBeforeNow(sql: SqlStorage, itemId: number): number | null {
  const [now] = sql
    .exec<{ position: number }>(
      "SELECT position FROM items WHERE item_id = ?",
      itemId,
    )
    .toArray();
  return now === undefined
    ? null
    : itemBefore(sql, { itemId, position: now.position });
}

/** Which of `ids` are items here, archived ones included. */
function itemsHere(sql: SqlStorage, ids: readonly number[]): Set<number> {
  return new Set(
    sql
      .exec<{ item_id: number }>(
        "SELECT item_id FROM items WHERE item_id IN (SELECT value FROM json_each(?))",
        JSON.stringify(ids),
      )
      .toArray()
      .map((r) => r.item_id),
  );
}

function deleteItem(sql: SqlStorage, itemId: number): boolean {
  const [gone] = sql
    .exec<{ archived_at: number | null }>(
      "DELETE FROM items WHERE item_id = ? RETURNING archived_at",
      itemId,
    )
    .toArray();
  // Its changes stay in the log, so it leaves the counts as an archived item does: for good.
  if (gone !== undefined && gone.archived_at === null)
    addToTree(sql, loggedChanges(sql, itemId, 1));
  sql.exec("DELETE FROM item_values WHERE item_id = ?", itemId);
  sql.exec("DELETE FROM item_states WHERE item_id = ?", itemId);
  liveChanged(sql, itemId, () => undefined);
  return gone !== undefined;
}

/** An item whose issue was deleted, as deleted_items keeps it: its rows, as they were. */
interface KeptItem {
  readonly item: ItemRow & {
    readonly repo_id: number;
    readonly number: number;
    readonly title: string;
  };
  readonly values: readonly (ValueRow & { readonly updated_at: number })[];
  readonly states: readonly {
    readonly at: number;
    readonly state: Projects.ItemState;
    readonly was: Projects.ItemState | null;
    readonly logged: number;
  }[];
}

/** What's kept of an issue deleted in its repository: `item` undefined when it was no item here. */
interface DeletedItem {
  readonly deletedAt: number;
  readonly item: KeptItem | undefined;
}

function selectDeleted(
  sql: SqlStorage,
  repoId: number,
  number: number,
): DeletedItem | undefined {
  const [row] = sql
    .exec<{ deleted_at: number; kept: string | null }>(
      "SELECT deleted_at, kept FROM deleted_items WHERE repo_id = ? AND number = ?",
      repoId,
      number,
    )
    .toArray();
  if (row === undefined) return undefined;
  return {
    deletedAt: row.deleted_at,
    // Written only by setAside.
    item: row.kept === null ? undefined : (JSON.parse(row.kept) as KeptItem),
  };
}

/**
 * The issue was deleted in its repository at `deletedAt`: its item, if it's one, leaves the Project as
 * a deleted item does, and is kept for a restore. Told again, what's kept stays. In the caller's
 * transaction, as it's kept and deleted together.
 */
function setAside(
  sql: SqlStorage,
  repoId: number,
  number: number,
  deletedAt: number,
): void {
  const [item] = sql
    .exec<KeptItem["item"]>(
      "SELECT " +
        ITEM_COLUMNS +
        ", repo_id, number, title FROM items WHERE repo_id = ? AND number = ?",
      repoId,
      number,
    )
    .toArray();
  const kept: KeptItem | undefined =
    item === undefined
      ? undefined
      : {
          item,
          values: sql
            .exec<KeptItem["values"][number]>(
              "SELECT item_id, field_id, kind, text, number, updated_at FROM item_values WHERE item_id = ?",
              item.item_id,
            )
            .toArray(),
          states: sql
            .exec<KeptItem["states"][number]>(
              "SELECT at, state, was, logged FROM item_states WHERE item_id = ?",
              item.item_id,
            )
            .toArray(),
        };
  sql.exec(
    "INSERT INTO deleted_items (repo_id, number, deleted_at, kept) VALUES (?, ?, ?, ?) " +
      "ON CONFLICT (repo_id, number) DO UPDATE SET deleted_at = excluded.deleted_at, kept = coalesce(excluded.kept, kept)",
    repoId,
    number,
    deletedAt,
    kept === undefined ? null : JSON.stringify(kept),
  );
  if (item !== undefined) deleteItem(sql, item.item_id);
}

/**
 * Nothing more is kept of the issue deleted at `deletedAt`: it's restored, or gone for good. One
 * deleted again since stays.
 */
function dropDeleted(
  sql: SqlStorage,
  repoId: number,
  number: number,
  deletedAt: number,
): void {
  sql.exec(
    "DELETE FROM deleted_items WHERE repo_id = ? AND number = ? AND deleted_at = ?",
    repoId,
    number,
    deletedAt,
  );
}

/**
 * The issue was restored: its item back as it was, under its id and in its place, with the values
 * whose field, option or iteration is still here, and counted in the burn-up again. In the caller's
 * transaction; the caller drops the kept row (dropDeleted).
 */
function takeBack(sql: SqlStorage, { item, values, states }: KeptItem): void {
  const id = item.item_id;
  sql.exec(
    "INSERT INTO items (item_id, content_type, repo_id, number, facts, title, position, archived_at, creator, created_at, updated_at, moved_at) " +
      "VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
    id,
    item.content_type,
    item.repo_id,
    item.number,
    item.facts,
    item.title,
    item.position,
    item.archived_at,
    item.creator,
    item.created_at,
    item.updated_at,
    item.moved_at,
  );
  for (const v of values) {
    const text = stillChosen(sql, v);
    if (text === undefined) continue;
    sql.exec(
      "INSERT INTO item_values (item_id, field_id, kind, text, number, updated_at) VALUES (?, ?, ?, ?, ?, ?)",
      id,
      v.field_id,
      v.kind,
      text,
      v.number,
      v.updated_at,
    );
  }
  for (const s of states)
    sql.exec(
      "INSERT INTO item_states (item_id, at, state, was, logged) VALUES (?, ?, ?, ?, ?)",
      id,
      s.at,
      s.state,
      s.was,
      s.logged,
    );
  if (item.archived_at !== null) return;
  addToTree(sql, loggedChanges(sql, id, -1));
  liveChanged(sql, id, () => readBack(sql, id));
}

/**
 * A kept value's text as its field holds it now; undefined when its field or its choice is gone. A deleted
 * field that can be restored takes it as it was: its restore checks its values' choices (restoreField).
 */
function stillChosen(sql: SqlStorage, v: ValueRow): string | null | undefined {
  if (selectField(sql, v.field_id) === undefined)
    return standing(sql, v.field_id) === "gone" ? undefined : v.text;
  if (v.kind === "option" || v.kind === "iteration")
    return choicesOf(sql, v.field_id).has(v.text ?? "") ? v.text : undefined;
  if (v.kind !== "options") return v.text;
  const has = choicesOf(sql, v.field_id);
  const left = (JSON.parse(v.text ?? "[]") as string[]).filter((o) =>
    has.has(o),
  );
  return left.length === 0 ? undefined : JSON.stringify(left);
}

/** An item come back to the open ones: its row and values, read by its id. */
function readBack(
  sql: SqlStorage,
  itemId: number,
): Projects.ItemVal | undefined {
  return itemsOf(
    sql,
    sql
      .exec<ItemRow>(
        "SELECT " + ITEM_COLUMNS + " FROM items WHERE item_id = ?",
        itemId,
      )
      .toArray(),
  )[0];
}

/** One value set, or cleared (`value` undefined). */
function setValue(
  sql: SqlStorage,
  itemId: number,
  fieldId: number,
  value:
    | { readonly kind: "number"; readonly number: number }
    | {
        readonly kind: "text" | "date" | "option" | "options" | "iteration";
        readonly text: string;
      }
    | undefined,
  at: number,
): void {
  if (fieldId === fieldNamed(sql, "Status")) {
    const to =
      value === undefined || value.kind === "number" ? null : value.text;
    if (statusHeld(sql, itemId, fieldId) !== to) itemMoved(sql, itemId, at);
  }
  if (value === undefined) {
    sql.exec(
      "DELETE FROM item_values WHERE item_id = ? AND field_id = ?",
      itemId,
      fieldId,
    );
    liveChanged(sql, itemId, (was) =>
      was === undefined
        ? was
        : { ...was, values: was.values.filter((v) => v.fieldId !== fieldId) },
    );
    return;
  }
  sql.exec(
    "INSERT INTO item_values (item_id, field_id, kind, text, number, updated_at) VALUES (?, ?, ?, ?, ?, ?) " +
      "ON CONFLICT (item_id, field_id) DO UPDATE SET kind = excluded.kind, text = excluded.text, number = excluded.number, updated_at = excluded.updated_at",
    itemId,
    fieldId,
    value.kind,
    value.kind === "number" ? null : value.text,
    value.kind === "number" ? value.number : null,
    at,
  );
  const stored = valueOf({
    item_id: itemId,
    field_id: fieldId,
    kind: value.kind,
    text: value.kind === "number" ? null : value.text,
    number: value.kind === "number" ? value.number : null,
  });
  liveChanged(sql, itemId, (was) => {
    if (was === undefined) return was;
    const had = was.values.findIndex((v) => v.fieldId === fieldId);
    return {
      ...was,
      values:
        had === -1
          ? [...was.values, stored]
          : was.values.map((v, i) => (i === had ? stored : v)),
    };
  });
}

// ---- views ----

type ViewRow = {
  view_id: number;
  number: number;
  name: string;
  layout: Projects.ViewLayout;
  filter: string | null;
  visible_fields: string;
  sort_by: string;
  group_by: string;
  vertical_group_by: string;
  slice_by: number | null;
  field_sums: string | null;
  roadmap: string | null;
  columns: string | null;
  position: number;
  creator: string;
  created_at: number;
  updated_at: number;
};

/**
 * A view as stored (its JSON written only by this module from checked values), less any field
 * deleted since: `fieldIds` are the Project's fields now.
 */
function viewOf(r: ViewRow, fieldIds: ReadonlySet<number>): Projects.ViewVal {
  const ids = (json: string): number[] =>
    (JSON.parse(json) as number[]).filter((id) => fieldIds.has(id));
  const roadmap =
    r.roadmap === null
      ? Projects.ROADMAP_DEFAULT
      : (JSON.parse(r.roadmap) as Projects.RoadmapSettings);
  const kept = (id: number | null): number | null =>
    id !== null && fieldIds.has(id) ? id : null;
  return {
    viewId: r.view_id,
    number: r.number,
    name: r.name,
    layout: r.layout,
    filter: r.filter,
    visibleFields: ids(r.visible_fields),
    sortBy: (JSON.parse(r.sort_by) as Projects.ViewSort[]).filter((s) =>
      fieldIds.has(s.fieldId),
    ),
    groupBy: ids(r.group_by),
    verticalGroupBy: ids(r.vertical_group_by),
    sliceBy: kept(r.slice_by),
    fieldSums: ((sums: Projects.FieldSums) => ({
      ...sums,
      fields: sums.fields.filter((id) => fieldIds.has(id)),
    }))(
      r.field_sums === null
        ? Projects.SUMS_DEFAULT
        : (JSON.parse(r.field_sums) as Projects.FieldSums),
    ),
    roadmap: {
      ...roadmap,
      startField: kept(roadmap.startField),
      targetField: kept(roadmap.targetField),
      markers: roadmap.markers.filter(
        (m) => m.kind === "milestone" || fieldIds.has(m.fieldId),
      ),
    },
    columns:
      r.columns === null
        ? Projects.COLUMNS_DEFAULT
        : (JSON.parse(r.columns) as Projects.ColumnSettings),
    position: r.position,
    creator: person(r.creator),
    createdAt: r.created_at,
    updatedAt: r.updated_at,
  };
}

/** The views, read once while the object is awake (see Kept). */
function keptViews(sql: SqlStorage): readonly Projects.ViewVal[] {
  const k = keptOf(sql);
  if (k.views === undefined) {
    const ids = new Set(keptFields(sql).map((f) => f.fieldId));
    k.views = sql
      .exec<ViewRow>("SELECT * FROM views ORDER BY position, view_id")
      .toArray()
      .map((r) => viewOf(r, ids));
  }
  return k.views;
}

/** Every view, in order (≤ MAX_VIEWS). */
function selectViews(sql: SqlStorage): Projects.ViewVal[] {
  return [...keptViews(sql)];
}

function selectView(
  sql: SqlStorage,
  number: number,
): Projects.ViewVal | undefined {
  return keptViews(sql).find((v) => v.number === number);
}

function countViews(sql: SqlStorage): number {
  return keptViews(sql).length;
}

/** A new view, last, numbered after every view the Project has had. */
function insertView(
  sql: SqlStorage,
  v: Omit<
    Projects.ViewVal,
    "viewId" | "number" | "position" | "createdAt" | "updatedAt"
  >,
  at: number,
): Projects.ViewVal {
  const next = sql
    .exec<{ number: number; position: number }>(
      "SELECT coalesce(max(number), 0) + 1 AS number, coalesce(max(position), 0) + 1 AS position FROM views",
    )
    .one();
  // A number is never reused: the highest a deleted view held is kept in sqlite_sequence's view_id,
  // so the number follows the larger of the two.
  const seq =
    sql
      .exec<{ seq: number }>(
        "SELECT seq FROM sqlite_sequence WHERE name = 'views'",
      )
      .toArray()[0]?.seq ?? 0;
  const number = Math.max(next.number, seq + 1);
  sql.exec(
    "INSERT INTO views (view_id, number, name, layout, filter, visible_fields, sort_by, group_by, vertical_group_by, slice_by, field_sums, roadmap, columns, position, creator, created_at, updated_at) " +
      "VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
    number,
    number,
    v.name,
    v.layout,
    v.filter,
    JSON.stringify(v.visibleFields),
    JSON.stringify(v.sortBy),
    JSON.stringify(v.groupBy),
    JSON.stringify(v.verticalGroupBy),
    v.sliceBy,
    JSON.stringify(v.fieldSums),
    JSON.stringify(v.roadmap),
    JSON.stringify(v.columns),
    next.position,
    JSON.stringify(v.creator),
    at,
    at,
  );
  viewsChanged(sql);
  const made = selectView(sql, number);
  if (made === undefined) throw new Error("view row missing after insert");
  return made;
}

function updateView(sql: SqlStorage, v: Projects.ViewVal, at: number): void {
  sql.exec(
    "UPDATE views SET name = ?, layout = ?, filter = ?, visible_fields = ?, sort_by = ?, group_by = ?, vertical_group_by = ?, slice_by = ?, field_sums = ?, roadmap = ?, columns = ?, updated_at = ? WHERE number = ?",
    v.name,
    v.layout,
    v.filter,
    JSON.stringify(v.visibleFields),
    JSON.stringify(v.sortBy),
    JSON.stringify(v.groupBy),
    JSON.stringify(v.verticalGroupBy),
    v.sliceBy,
    JSON.stringify(v.fieldSums),
    JSON.stringify(v.roadmap),
    JSON.stringify(v.columns),
    at,
    v.number,
  );
  viewChanged(sql, v.number);
}

/**
 * View `number` changed or moved: what's kept takes it as the table now holds it, and where, one
 * row, not every view's, so a run of changes to a view doesn't read them all each time.
 */
function viewChanged(sql: SqlStorage, number: number): void {
  const k = kept.get(sql);
  if (k?.views === undefined) return;
  const ids = new Set(keptFields(sql).map((f) => f.fieldId));
  const [now] = sql
    .exec<ViewRow>("SELECT * FROM views WHERE number = ?", number)
    .toArray()
    .map((r) => viewOf(r, ids));
  k.views =
    now === undefined
      ? undefined
      : k.views
          .map((x) => (x.number === number ? now : x))
          .toSorted((a, b) =>
            a.position === b.position
              ? a.viewId - b.viewId
              : a.position - b.position,
          );
}

/**
 * Places view `number` after view `after` (first for null), halfway between its new neighbors: one
 * row, however many views there are. Two views between which no number is left, after some 50 moves
 * into the same gap, have every view numbered 1..n again (≤ MAX_VIEWS), so the next move has room.
 */
function moveView(sql: SqlStorage, number: number, after: number | null): void {
  const others = keptViews(sql).filter((v) => v.number !== number);
  const at =
    after === null ? 0 : others.findIndex((v) => v.number === after) + 1;
  const before = others[at - 1]?.position;
  const next = others[at]?.position;
  const position =
    before === undefined
      ? (next ?? 1) - 1
      : next === undefined
        ? before + 1
        : (before + next) / 2;
  if (
    (before === undefined || position > before) &&
    (next === undefined || position < next)
  ) {
    sql.exec(
      "UPDATE views SET position = ? WHERE number = ?",
      position,
      number,
    );
    viewChanged(sql, number);
    return;
  }
  const order = others.map((v) => v.number);
  order.splice(at, 0, number);
  sql.exec(
    "UPDATE views SET position = o.key + 1 FROM json_each(?) AS o WHERE views.number = o.value",
    JSON.stringify(order),
  );
  viewsChanged(sql);
}

function deleteView(sql: SqlStorage, number: number): boolean {
  viewsChanged(sql);
  return (
    sql
      .exec<{ number: number }>(
        "DELETE FROM views WHERE number = ? RETURNING number",
        number,
      )
      .toArray().length > 0
  );
}

// ---- collaborators ----

type CollaboratorRow = {
  account_id: number;
  login: string;
  type: string;
  role: string;
};

function collaboratorOf(r: CollaboratorRow): Projects.Collaborator {
  return {
    person: {
      id: r.account_id,
      login: r.login,
      type: r.type === "Bot" ? "Bot" : "User",
    },
    role: r.role === "admin" ? "admin" : r.role === "write" ? "write" : "read",
  };
}

/** The caller's own role here, if they were given one since `after`. */
function selectCollaboratorRole(
  sql: SqlStorage,
  accountId: number,
  after = 0,
): Projects.ProjectRole | undefined {
  const r = sql
    .exec<CollaboratorRow>(
      "SELECT account_id, login, type, role FROM collaborators WHERE account_id = ? AND updated_at > ?",
      accountId,
      after,
    )
    .toArray()[0];
  return r === undefined ? undefined : collaboratorOf(r).role;
}

/** When each collaborator's role was last given, by account. */
const selectRolesGiven = (sql: SqlStorage): ReadonlyMap<number, number> =>
  new Map(
    sql
      .exec<{ readonly id: number; readonly at: number }>(
        "SELECT account_id AS id, updated_at AS at FROM collaborators",
      )
      .toArray()
      .map((r) => [r.id, r.at]),
  );

/** Every collaborator, by login. */
function selectCollaborators(sql: SqlStorage): Projects.Collaborator[] {
  return (
    sql
      .exec<CollaboratorRow>(
        "SELECT account_id, login, type, role FROM collaborators",
      )
      .toArray()
      // By login here: no index gives lower(login)'s order, and a sort's would read each row twice.
      .sort((a, b) => {
        const x = a.login.toLowerCase();
        const y = b.login.toLowerCase();
        return x < y ? -1 : x > y ? 1 : 0;
      })
      .map(collaboratorOf)
  );
}

/** The roles these accounts hold by name, each by its key; one that holds none is left out. */
function selectRolesOf(
  sql: SqlStorage,
  accountIds: readonly number[],
): Projects.RolesGiven["roles"] {
  return sql
    .exec<{ readonly accountId: number; readonly role: string }>(
      "SELECT account_id AS accountId, role FROM collaborators WHERE account_id IN (SELECT value FROM json_each(?))",
      JSON.stringify(accountIds),
    )
    .toArray()
    .map((r) => ({ accountId: r.accountId, role: roleOfText(r.role) }));
}

// ---- status updates ----

type StatusUpdateRow = {
  id: number;
  status: Projects.StatusUpdateStatus | null;
  start_date: string | null;
  target_date: string | null;
  body: string;
  creator: string;
  created_at: number;
  updated_at: number;
};

const STATUS_UPDATE_COLUMNS =
  "id, status, start_date, target_date, body, creator, created_at, updated_at";

const statusUpdateOf = (r: StatusUpdateRow): Projects.StatusUpdateVal => ({
  id: r.id,
  status: r.status,
  startDate: r.start_date,
  targetDate: r.target_date,
  body: r.body,
  creator: JSON.parse(r.creator) as Projects.ProjectPerson,
  createdAt: r.created_at,
  updatedAt: r.updated_at,
});

/** A page of status updates, newest first: `first` of them older than `before` (an id; null: the newest). */
function selectStatusUpdates(
  sql: SqlStorage,
  first: number,
  before: number | null,
): { readonly updates: Projects.StatusUpdateVal[]; readonly more: boolean } {
  const rows = sql
    .exec<StatusUpdateRow>(
      "SELECT " +
        STATUS_UPDATE_COLUMNS +
        " FROM status_updates WHERE id < ? ORDER BY id DESC LIMIT ?",
      before ?? Number.MAX_SAFE_INTEGER,
      first + 1,
    )
    .toArray();
  return {
    updates: rows.slice(0, first).map(statusUpdateOf),
    more: rows.length > first,
  };
}

function selectStatusUpdate(
  sql: SqlStorage,
  id: number,
): Projects.StatusUpdateVal | undefined {
  const [row] = sql
    .exec<StatusUpdateRow>(
      "SELECT " + STATUS_UPDATE_COLUMNS + " FROM status_updates WHERE id = ?",
      id,
    )
    .toArray();
  return row === undefined ? undefined : statusUpdateOf(row);
}

/** What the lists of Projects show of the newest status update: its status and target date. */
function newestStatus(sql: SqlStorage): StatusFacts {
  const newest = selectStatusUpdates(sql, 1, null).updates[0];
  return {
    status: newest?.status ?? undefined,
    targetDate: newest?.targetDate ?? undefined,
  };
}

function countStatusUpdates(sql: SqlStorage): number {
  return sql
    .exec<{ n: number }>("SELECT count(*) AS n FROM status_updates")
    .one().n;
}

function insertStatusUpdate(
  sql: SqlStorage,
  s: Projects.StatusUpdateSave,
  creator: Projects.ProjectPerson,
  at: number,
): Projects.StatusUpdateVal {
  return statusUpdateOf(
    sql
      .exec<StatusUpdateRow>(
        "INSERT INTO status_updates (status, start_date, target_date, body, creator, created_at, updated_at) " +
          "VALUES (?, ?, ?, ?, ?, ?, ?) RETURNING " +
          STATUS_UPDATE_COLUMNS,
        s.status,
        s.startDate,
        s.targetDate,
        s.body,
        JSON.stringify(creator),
        at,
        at,
      )
      .one(),
  );
}

function updateStatusUpdate(
  sql: SqlStorage,
  id: number,
  s: Projects.StatusUpdateSave,
  at: number,
): Projects.StatusUpdateVal | undefined {
  const [row] = sql
    .exec<StatusUpdateRow>(
      "UPDATE status_updates SET status = ?, start_date = ?, target_date = ?, body = ?, updated_at = ? " +
        "WHERE id = ? RETURNING " +
        STATUS_UPDATE_COLUMNS,
      s.status,
      s.startDate,
      s.targetDate,
      s.body,
      at,
      id,
    )
    .toArray();
  return row === undefined ? undefined : statusUpdateOf(row);
}

function deleteStatusUpdate(sql: SqlStorage, id: number): boolean {
  return (
    sql
      .exec<{ id: number }>(
        "DELETE FROM status_updates WHERE id = ? RETURNING id",
        id,
      )
      .toArray().length > 0
  );
}

// ---- charts ----

type ChartRow = {
  number: number;
  name: string;
  layout: Projects.ChartLayout | null;
  x_field: number | null;
  group_field: number | null;
  time_range: Projects.BurnupRange | null;
  time_from: number | null;
  time_to: number | null;
  sum_field: number | null;
  measure: Projects.ChartMeasure;
  filter: string | null;
};

/** The table's checks keep one of the two: a field and a layout, or a range over time. */
function chartOf(r: ChartRow): Projects.ChartVal {
  const both = {
    number: r.number,
    name: r.name,
    sumField: r.sum_field,
    filter: r.filter,
  };
  if (r.x_field !== null && r.layout !== null)
    return {
      ...both,
      kind: "field",
      layout: r.layout,
      xField: r.x_field,
      groupField: r.group_field,
      measure: r.measure,
    };
  return {
    ...both,
    kind: "time",
    range: r.time_range ?? "2w",
    from: r.time_from,
    to: r.time_to,
  };
}

/** What a chart draws, as CHART_COLUMNS takes it. */
const chartValues = (c: Projects.ChartSave): (string | number | null)[] =>
  c.kind === "field"
    ? [
        c.name,
        c.layout,
        c.xField,
        c.groupField,
        null,
        null,
        null,
        c.sumField,
        c.measure,
        c.filter,
      ]
    : [
        c.name,
        null,
        null,
        null,
        c.range,
        c.from,
        c.to,
        c.sumField,
        "sum",
        c.filter,
      ];

const CHART_COLUMNS =
  "name, layout, x_field, group_field, time_range, time_from, time_to, sum_field, measure, filter";

function selectCharts(sql: SqlStorage): Projects.ChartVal[] {
  return sql
    .exec<ChartRow>(
      "SELECT number, " + CHART_COLUMNS + " FROM charts ORDER BY number",
    )
    .toArray()
    .map(chartOf);
}

function insertChart(
  sql: SqlStorage,
  c: Projects.ChartSave,
  at: number,
): number {
  return sql
    .exec<{ number: number }>(
      "INSERT INTO charts (number, " +
        CHART_COLUMNS +
        ", created_at, updated_at) " +
        "VALUES ((SELECT coalesce(max(number), 0) + 1 FROM charts), ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) RETURNING number",
      ...chartValues(c),
      at,
      at,
    )
    .one().number;
}

function updateChart(
  sql: SqlStorage,
  number: number,
  c: Projects.ChartSave,
  at: number,
): void {
  sql.exec(
    "UPDATE charts SET (" +
      CHART_COLUMNS +
      ", updated_at) = (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) WHERE number = ?",
    ...chartValues(c),
    at,
    number,
  );
}

function deleteChart(sql: SqlStorage, number: number): void {
  sql.exec("DELETE FROM charts WHERE number = ?", number);
}

function countCharts(sql: SqlStorage): number {
  return sql.exec<{ n: number }>("SELECT count(*) AS n FROM charts").one().n;
}

// ---- workflows ----

type WorkflowRow = {
  number: number;
  kind: Projects.WorkflowKind;
  name: string;
  filter: string | null;
  enabled: number;
  option_id: string | null;
  updated_at: number;
  by_id: number | null;
  by_login: string | null;
  by_type: Projects.ProjectPerson["type"] | null;
};

/** A workflow as someone changed or made it: who last did, none for a copy's. */
interface WorkflowSet {
  readonly number: number;
  readonly kind: Projects.WorkflowKind;
  readonly name: string;
  readonly filter: string | null;
  readonly enabled: boolean;
  readonly optionId: string | null;
  readonly updatedAt: number;
  readonly by: Projects.ProjectPerson | undefined;
}

/** The workflows someone has changed or made, by number; a built-in not here runs as GitHub's default. */
function selectWorkflows(sql: SqlStorage): Map<number, WorkflowSet> {
  return new Map(
    sql
      .exec<WorkflowRow>(
        "SELECT number, kind, name, filter, enabled, option_id, updated_at, by_id, by_login, by_type FROM workflows ORDER BY number",
      )
      .toArray()
      .map((r) => [
        r.number,
        {
          number: r.number,
          kind: r.kind,
          name: r.name,
          filter: r.filter,
          enabled: r.enabled === 1,
          optionId: r.option_id,
          updatedAt: r.updated_at,
          by:
            r.by_id === null || r.by_login === null || r.by_type === null
              ? undefined
              : { id: r.by_id, login: r.by_login, type: r.by_type },
        },
      ]),
  );
}

/** A workflow, what it runs for and does; `by` undefined keeps whoever last changed it (a copy's, or Status's rename). */
interface WorkflowSave {
  readonly number: number;
  readonly kind: Projects.WorkflowKind;
  readonly name: string;
  readonly filter: string | null;
  readonly enabled: boolean;
  readonly optionId: string | null;
}

function setWorkflow(
  sql: SqlStorage,
  w: WorkflowSave,
  at: number,
  by?: Projects.ProjectPerson,
): void {
  sql.exec(
    "INSERT INTO workflows (number, kind, name, filter, enabled, option_id, updated_at, by_id, by_login, by_type) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?) " +
      "ON CONFLICT (number) DO UPDATE SET name = excluded.name, filter = excluded.filter, " +
      "enabled = excluded.enabled, option_id = excluded.option_id, " +
      "updated_at = excluded.updated_at, by_id = coalesce(excluded.by_id, by_id), " +
      "by_login = coalesce(excluded.by_login, by_login), by_type = coalesce(excluded.by_type, by_type)",
    w.number,
    w.kind,
    w.name,
    w.filter,
    w.enabled ? 1 : 0,
    w.optionId,
    at,
    by?.id ?? null,
    by?.login ?? null,
    by?.type ?? null,
  );
}

// A duplicate's number: past the nine built-ins, whether or not they have rows yet, and past every
// number ever given, kept in sqlite_sequence, so a deleted one's number (which a form or a link may
// still name) never comes back as another workflow.
function nextWorkflowNumber(sql: SqlStorage): number {
  const seq =
    sql
      .exec<{ seq: number }>(
        "SELECT seq FROM sqlite_sequence WHERE name = 'workflows'",
      )
      .toArray()[0]?.seq ?? 0;
  return Math.max(seq, Projects.WORKFLOWS.length) + 1;
}

function deleteWorkflow(sql: SqlStorage, number: number): void {
  sql.exec("DELETE FROM workflows WHERE number = ?", number);
}

/** Auto-archive as someone set it; undefined where nobody has. */
function selectAutoArchive(
  sql: SqlStorage,
): (Projects.AutoArchiveVal & { readonly nextAt: number | null }) | undefined {
  return sql
    .exec<{
      enabled: number;
      filter: string;
      updated_at: number;
      next_at: number | null;
    }>("SELECT enabled, filter, updated_at, next_at FROM auto_archive")
    .toArray()
    .map((r) => ({
      enabled: r.enabled === 1,
      filter: r.filter,
      updatedAt: r.updated_at,
      nextAt: r.next_at,
    }))[0];
}

/** Auto-archive set: on, it looks at once; off, not at all. */
function setAutoArchive(
  sql: SqlStorage,
  a: Projects.AutoArchiveSave,
  at: number,
): void {
  sql.exec(
    "INSERT INTO auto_archive (id, enabled, filter, updated_at, next_at) VALUES (1, ?, ?, ?, ?) " +
      "ON CONFLICT (id) DO UPDATE SET enabled = excluded.enabled, filter = excluded.filter, " +
      "updated_at = excluded.updated_at, next_at = excluded.next_at",
    a.enabled ? 1 : 0,
    a.filter,
    at,
    a.enabled ? at : null,
  );
}

function setArchiveNext(sql: SqlStorage, nextAt: number): void {
  sql.exec("UPDATE auto_archive SET next_at = ?", nextAt);
}

/** The items auto-archive leaves alone: someone restored them, and its filter has matched them since. */
function selectArchiveKept(sql: SqlStorage): Set<number> {
  return new Set(
    sql
      .exec<{ item_id: number }>("SELECT item_id FROM auto_archive_kept")
      .toArray()
      .map((r) => r.item_id),
  );
}

function keepFromArchive(sql: SqlStorage, itemId: number): void {
  sql.exec(
    "INSERT INTO auto_archive_kept (item_id) VALUES (?) ON CONFLICT DO NOTHING",
    itemId,
  );
}

function dropArchiveKept(sql: SqlStorage, itemId: number): void {
  sql.exec("DELETE FROM auto_archive_kept WHERE item_id = ?", itemId);
}

type AutoAddRow = {
  number: number;
  repo_id: number;
  owner: string;
  repo: string;
  filter: string;
  enabled: number;
  by_id: number;
  by_login: string;
  by_type: Projects.ProjectPerson["type"];
  updated_at: number;
};

function selectAutoAdds(sql: SqlStorage): Projects.AutoAddVal[] {
  return sql
    .exec<AutoAddRow>(
      "SELECT number, repo_id, owner, repo, filter, enabled, by_id, by_login, by_type, updated_at FROM auto_adds ORDER BY number",
    )
    .toArray()
    .map((r) => ({
      number: r.number,
      repoId: r.repo_id,
      owner: r.owner,
      repo: r.repo,
      filter: r.filter,
      enabled: r.enabled === 1,
      by: { id: r.by_id, login: r.by_login, type: r.by_type },
      updatedAt: r.updated_at,
    }));
}

/** An auto-add made, or changed under its number. */
function putAutoAdd(
  sql: SqlStorage,
  a: Omit<Projects.AutoAddVal, "updatedAt">,
  at: number,
): void {
  sql.exec(
    "INSERT INTO auto_adds (number, repo_id, owner, repo, filter, enabled, by_id, by_login, by_type, updated_at) " +
      "VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT (number) DO UPDATE SET filter = excluded.filter, " +
      "enabled = excluded.enabled, by_id = excluded.by_id, by_login = excluded.by_login, " +
      "by_type = excluded.by_type, updated_at = excluded.updated_at",
    a.number,
    a.repoId,
    a.owner,
    a.repo,
    a.filter,
    a.enabled ? 1 : 0,
    a.by.id,
    a.by.login,
    a.by.type,
    at,
  );
}

function deleteAutoAdd(sql: SqlStorage, number: number): void {
  sql.exec("DELETE FROM auto_adds WHERE number = ?", number);
}

/** Each set: a role given or changed, or "none" taking it away. */
function setCollaborators(
  sql: SqlStorage,
  sets: readonly Projects.CollaboratorSet[],
  at: number,
): void {
  for (const s of sets)
    if (s.role === "none")
      sql.exec("DELETE FROM collaborators WHERE account_id = ?", s.person.id);
    else
      sql.exec(
        "INSERT INTO collaborators (account_id, login, type, role, updated_at) VALUES (?, ?, ?, ?, ?) " +
          "ON CONFLICT (account_id) DO UPDATE SET login = excluded.login, type = excluded.type, " +
          "role = excluded.role, updated_at = excluded.updated_at",
        s.person.id,
        s.person.login,
        s.person.type,
        s.role,
        at,
      );
}

const roleOfText = (r: string): Projects.ProjectRole =>
  r === "admin" ? "admin" : r === "write" ? "write" : "read";

/** The teams given a role here, by id (at most MAX_TEAM_COLLABORATORS). */
function selectTeamCollaborators(sql: SqlStorage): Projects.TeamCollaborator[] {
  return sql
    .exec<{ readonly team_id: number; readonly role: string }>(
      "SELECT team_id, role FROM team_collaborators ORDER BY team_id",
    )
    .toArray()
    .map((r) => ({ teamId: r.team_id, role: roleOfText(r.role) }));
}

/** The highest role any of `teams` (the caller's, as the standing call names them) holds here. */
function selectTeamRole(
  sql: SqlStorage,
  teams: readonly number[],
): Projects.ProjectRole | undefined {
  if (teams.length === 0) return undefined;
  const r = sql
    .exec<{ readonly role: string | null }>(
      "SELECT MAX(CASE role WHEN 'admin' THEN 3 WHEN 'write' THEN 2 ELSE 1 END) AS role" +
        " FROM team_collaborators WHERE team_id IN (SELECT value FROM json_each(?))",
      JSON.stringify(teams),
    )
    .toArray()[0];
  const rank = r?.role ?? null;
  return rank === null
    ? undefined
    : (["read", "write", "admin"] as const)[Number(rank) - 1];
}

/** Each set gives a team a role here, or takes it away ("none"). */
function setTeamCollaborators(
  sql: SqlStorage,
  sets: readonly Projects.TeamCollaboratorSet[],
  at: number,
): void {
  for (const s of sets)
    if (s.role === "none")
      sql.exec("DELETE FROM team_collaborators WHERE team_id = ?", s.teamId);
    else
      sql.exec(
        "INSERT INTO team_collaborators (team_id, role, updated_at) VALUES (?, ?, ?) " +
          "ON CONFLICT (team_id) DO UPDATE SET role = excluded.role, updated_at = excluded.updated_at",
        s.teamId,
        s.role,
        at,
      );
}

export type {
  DeletedItem,
  ItemAlone,
  KeptItem,
  StateCounts,
  StateRow,
  TreeChange,
  WorkflowSave,
};
export {
  selectTeamCollaborators,
  selectTeamRole,
  setTeamCollaborators,
  selectCollaboratorRole,
  setBaseRole,
  selectCollaborators,
  selectRolesGiven,
  selectRolesOf,
  setCollaborators,
  selectArchived,
  selectArchivedRepos,
  selectItemsById,
  selectLiveItems,
  countViews,
  deleteView,
  moveView,
  insertView,
  forget,
  selectView,
  selectViews,
  updateView,
  countFields,
  countItems,
  countOpenItems,
  fillOpenValues,
  openValuesFilled,
  openValuesPending,
  openColumns,
  selectOpenPages,
  selectRepos,
  deleteField,
  selectDeletedFields,
  restoreField,
  endField,
  deleteItem,
  selectDeleted,
  itemMade,
  selectHeld,
  setAside,
  takeBack,
  dropDeleted,
  selectStates,
  selectStatesBefore,
  countStatesBefore,
  changesAfter,
  addToTree,
  logFrom,
  statesFrom,
  fieldNamed,
  insertField,
  insertItem,
  insertProject,
  itemBefore,
  itemOfContent,
  moveItem,
  itemBeforeNow,
  itemsHere,
  projectsMigrations as migrations,
  renameField,
  selectField,
  selectFields,
  fieldsNaming,
  fieldsTitled,
  hasIteration,
  iterationWindow,
  selectContentRefs,
  selectContained,
  selectItem,
  selectItemAlone,
  selectItemRow,
  storedValue,
  selectItems,
  selectProject,
  setArchived,
  selectArchiveKept,
  keepFromArchive,
  dropArchiveKept,
  setDraft,
  setFacts,
  selectWorkflows,
  selectAutoArchive,
  setAutoArchive,
  setArchiveNext,
  selectAutoAdds,
  putAutoAdd,
  deleteAutoAdd,
  selectCharts,
  selectStatusUpdates,
  selectStatusUpdate,
  countStatusUpdates,
  newestStatus,
  setUnlisted,
  setRelisting,
  setListed,
  setListFailed,
  selectUnlisted,
  insertStatusUpdate,
  updateStatusUpdate,
  deleteStatusUpdate,
  insertChart,
  updateChart,
  deleteChart,
  countCharts,
  selectDrafts,
  setWorkflow,
  nextWorkflowNumber,
  deleteWorkflow,
  convertItem,
  takeItemId,
  takeItemIds,
  itemsOfContent,
  setIterations,
  setOptions,
  setValue,
  touchField,
  fieldUse,
  touchItem,
  touchProject,
  updateProject,
  selectDeletion,
  setDeleted,
  setRestored,
  setEnding,
};

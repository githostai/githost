// The project-items aspect's table (migrations/project-items): the Projects each issue or pull
// request here is an item of. Every statement reads or writes one issue's rows by key.
import type { SqlStorage } from "@cloudflare/workers-types";
import type { Migration } from "@githost/lib/migrate";
import {
  PROJECTS_OF_MAX,
  PROJECTS_OF_ROWS,
  type ItemStatus,
  type Listed,
  type ListedPage,
  type Membership,
  type ProjectHolding,
} from "./project-items.ts";
import type * as Projects from "../projects/projects.ts";
import migration0005 from "../../migrations/project-items/0005-tables.sql";
import migration0006 from "../../migrations/project-items/0006-no-folders.sql";
import migration0007 from "../../migrations/project-items/0007-by-project.sql";

const projectItemsMigrations: readonly Migration[] = [
  { aspect: "project-items", version: 5, name: "tables", sql: migration0005 },
  {
    aspect: "project-items",
    version: 6,
    name: "no-folders",
    sql: migration0006,
  },
  {
    aspect: "project-items",
    version: 7,
    name: "by-project",
    sql: migration0007,
  },
];

/** The issue is item `itemId` of Project `projectId`: recorded, or its item id told again. */
function join(
  sql: SqlStorage,
  number: number,
  m: Membership,
  now: number,
): void {
  sql.exec(
    "INSERT INTO project_items (number, project_id, item_id, joined_at) VALUES (?, ?, ?, ?) " +
      "ON CONFLICT (number, project_id) DO UPDATE SET item_id = excluded.item_id",
    number,
    m.projectId,
    m.itemId,
    now,
  );
}

/**
 * What the Project answered or told: its item for the issue, and the item's Status. Only on a
 * membership still here (none is made).
 */
function rejoin(
  sql: SqlStorage,
  number: number,
  m: Membership & { readonly status: ItemStatus },
): void {
  sql.exec(
    "UPDATE project_items SET item_id = ?, status_option = ?, status_name = ? WHERE number = ? AND project_id = ?",
    m.itemId,
    m.status?.optionId ?? null,
    m.status?.name ?? null,
    number,
    m.projectId,
  );
}

/** The issue is no longer an item of `projectId`. */
function leave(sql: SqlStorage, number: number, projectId: number): void {
  sql.exec(
    "DELETE FROM project_items WHERE number = ? AND project_id = ?",
    number,
    projectId,
  );
}

/**
 * The issue changed: each of its Projects not already waiting is marked waiting, and returned, so the
 * caller queues one message for each. One waiting already reads the change when it runs.
 */
function markChanged(sql: SqlStorage, number: number): number[] {
  return sql
    .exec<{ project_id: number }>(
      "UPDATE project_items SET pending = 1 WHERE number = ? AND pending = 0 RETURNING project_id",
      number,
    )
    .toArray()
    .map((r) => r.project_id);
}

/** Whether any issue or pull request here is a Project's item. */
const anyMember = (sql: SqlStorage): boolean =>
  sql.exec("SELECT 1 FROM project_items WHERE number > 0 LIMIT 1").toArray()
    .length > 0;

/**
 * The issues and pull requests that carry a label, or are in a milestone, or (`repository`) are a
 * Project's item at all, from number `from`: `limit` at most.
 */
function carrying(
  sql: SqlStorage,
  of: {
    readonly kind: "label" | "milestone" | "repository";
    readonly id: number;
  },
  from: number,
  limit: number,
): number[] {
  if (of.kind === "repository") {
    // One seek on the primary key a number, so an issue in many Projects is read once, not once each.
    const found: number[] = [];
    let at = Math.max(from, 1);
    while (found.length < limit) {
      const [row] = sql
        .exec<{ number: number }>(
          "SELECT number FROM project_items WHERE number >= ? ORDER BY number LIMIT 1",
          at,
        )
        .toArray();
      if (row === undefined) break;
      found.push(row.number);
      at = row.number + 1;
    }
    return found;
  }
  return sql
    .exec<{ number: number }>(
      of.kind === "label"
        ? "SELECT number FROM issue_labels INDEXED BY issue_labels_label WHERE label_id = ? AND number >= ? ORDER BY number LIMIT ?"
        : "SELECT number FROM issues INDEXED BY issues_milestone WHERE milestone = ? AND number >= ? ORDER BY number LIMIT ?",
      of.id,
      from,
      limit,
    )
    .toArray()
    .map((r) => r.number);
}

/** The Projects issue `number` is an item of, after `projectId`: `limit` at most. */
function holdersAfter(
  sql: SqlStorage,
  number: number,
  projectId: number,
  limit: number,
): number[] {
  return sql
    .exec<{ project_id: number }>(
      "SELECT project_id FROM project_items WHERE number = ? AND project_id > ? ORDER BY project_id LIMIT ?",
      number,
      projectId,
      limit,
    )
    .toArray()
    .map((r) => r.project_id);
}

/** Marks one item waiting. False when it already was: that message will read the change too. */
function markWaiting(
  sql: SqlStorage,
  number: number,
  projectId: number,
): boolean {
  return (
    sql
      .exec(
        "UPDATE project_items SET pending = 1 WHERE number = ? AND project_id = ? AND pending = 0 RETURNING project_id",
        number,
        projectId,
      )
      .toArray().length > 0
  );
}

/** A message for it runs: no longer waiting. False when the row is gone (the item left). */
function take(sql: SqlStorage, number: number, projectId: number): boolean {
  return (
    sql
      .exec(
        "UPDATE project_items SET pending = 0 WHERE number = ? AND project_id = ? RETURNING number",
        number,
        projectId,
      )
      .toArray().length > 0
  );
}

/** A page of the Projects the issue is an item of, by Project id: `first` after `after`. */
function memberships(
  sql: SqlStorage,
  number: number,
  q: { readonly first: number; readonly after: number },
): ListedPage {
  const rows = sql
    .exec<{
      project_id: number;
      item_id: number;
      status_option: string | null;
      status_name: string | null;
    }>(
      "SELECT project_id, item_id, status_option, status_name FROM project_items WHERE number = ? AND project_id > ? ORDER BY project_id LIMIT ?",
      number,
      q.after,
      q.first + 1,
    )
    .toArray();
  const total =
    sql
      .exec<{ n: number }>(
        "SELECT count(*) AS n FROM project_items WHERE number = ?",
        number,
      )
      .toArray()[0]?.n ?? 0;
  const page = rows.slice(0, q.first).map((r): Listed => ({
    projectId: r.project_id,
    itemId: r.item_id,
    status:
      r.status_option === null
        ? null
        : { optionId: r.status_option, name: r.status_name ?? "" },
  }));
  return {
    rows: page,
    total,
    after: rows.length > q.first ? (page.at(-1)?.projectId ?? null) : null,
  };
}

/** Which Projects `numbers` (at most PROJECTS_OF_MAX) are items of: those holding the most first. */
function projectsOf(
  sql: SqlStorage,
  numbers: readonly number[],
): ProjectHolding[] {
  const rows = sql
    .exec<{ project_id: number; number: number }>(
      // In the primary key's order, so the LIMIT stops the read: at most PROJECTS_OF_ROWS memberships.
      "SELECT project_id, number FROM project_items WHERE number IN (SELECT value FROM json_each(?)) ORDER BY number, project_id LIMIT ?",
      JSON.stringify(numbers.slice(0, PROJECTS_OF_MAX)),
      PROJECTS_OF_ROWS,
    )
    .toArray();
  const held = new Map<number, number[]>();
  for (const r of rows)
    held.set(r.project_id, [...(held.get(r.project_id) ?? []), r.number]);
  return [...held]
    .map(([projectId, ns]) => ({ projectId, numbers: ns }))
    .sort((a, b) =>
      a.numbers.length !== b.numbers.length
        ? b.numbers.length - a.numbers.length
        : a.projectId - b.projectId,
    );
}

/**
 * The pull requests here that named issue `number` (its cross-references, as its page lists them),
 * the latest to name it first: a seek on issue_events_xref, and those few sorted in memory.
 */
function linkedPulls(
  sql: SqlStorage,
  repoId: number,
  number: number,
  limit: number,
): Projects.LinkedPull[] {
  return sql
    .exec<{
      number: number;
      title: string;
      state: string;
      mergedAt: number | null;
      draft: number;
    }>(
      "SELECT p.number, p.title, p.state, p.merged_at AS mergedAt, d.draft AS draft " +
        "FROM issue_events e JOIN issues p ON p.number = json_extract(e.data, '$.sourceNumber') " +
        "JOIN pulls d ON d.number = p.number " +
        "WHERE e.event = 'cross-referenced' AND e.number = ? AND json_extract(e.data, '$.sourceRepoId') = ? " +
        "AND p.is_pull = 1 ORDER BY e.event_id DESC LIMIT ?",
      number,
      repoId,
      limit,
    )
    .toArray()
    .map((r) => ({
      number: r.number,
      title: r.title,
      state: r.state === "closed" ? "closed" : "open",
      merged: r.mergedAt !== null,
      draft: r.draft !== 0,
    }));
}

/** The most issues one change to a pull request tells the Projects of. */
const MAX_NAMED = 100;

/**
 * The issues here that pull `number` named and that are items of a Project, the latest named first:
 * a seek on issue_events_xref_source, whose expressions this query repeats exactly.
 */
function issuesNamedBy(
  sql: SqlStorage,
  repoId: number,
  number: number,
): number[] {
  return sql
    .exec<{ number: number }>(
      "SELECT e.number FROM issue_events e WHERE e.event = 'cross-referenced' " +
        "AND json_extract(e.data, '$.sourceRepoId') = ? AND json_extract(e.data, '$.sourceNumber') = ? " +
        "AND EXISTS (SELECT 1 FROM project_items m WHERE m.number = e.number) " +
        "ORDER BY e.event_id DESC LIMIT ?",
      repoId,
      number,
      MAX_NAMED,
    )
    .toArray()
    .map((r) => r.number);
}

/** Project `projectId` adds from here by itself, or no longer does. */
function setAutoAdd(sql: SqlStorage, projectId: number, on: boolean): void {
  if (on)
    sql.exec(
      "INSERT INTO auto_add_projects (project_id) VALUES (?) ON CONFLICT DO NOTHING",
      projectId,
    );
  else {
    sql.exec("DELETE FROM auto_add_projects WHERE project_id = ?", projectId);
    sql.exec("DELETE FROM auto_add_waiting WHERE project_id = ?", projectId);
  }
}

/** The Projects that hold anything from here, by id: `limit` at most, a seek each. */
function selectProjects(sql: SqlStorage, limit: number): number[] {
  return sql
    .exec<{ project_id: number }>(
      "WITH RECURSIVE p(project_id) AS (SELECT min(project_id) FROM project_items " +
        "UNION ALL SELECT (SELECT min(project_id) FROM project_items WHERE project_id > p.project_id) " +
        "FROM p WHERE p.project_id IS NOT NULL LIMIT ?" +
        ") SELECT project_id FROM p WHERE project_id IS NOT NULL",
      limit,
    )
    .toArray()
    .map((r) => r.project_id);
}

/** The Projects that add from here by themselves: few (project-items-ops.ts MAX_AUTO_ADD_PROJECTS). */
const selectAutoAdds = (sql: SqlStorage): number[] =>
  sql
    .exec<{ project_id: number }>(
      "SELECT project_id FROM auto_add_projects ORDER BY project_id",
    )
    .toArray()
    .map((r) => r.project_id);

/**
 * No Project adds from here by itself: the repository changed hands, and those were the last
 * owner's choices. One row a Project.
 */
function endAutoAdds(sql: SqlStorage): void {
  sql.exec("DELETE FROM auto_add_waiting");
  sql.exec("DELETE FROM auto_add_projects");
}

/** How many other Projects add from here by themselves. */
function countAutoAddsBut(sql: SqlStorage, projectId: number): number {
  return sql
    .exec<{ n: number }>(
      "SELECT count(*) AS n FROM auto_add_projects WHERE project_id <> ?",
      projectId,
    )
    .one().n;
}

/**
 * The issue opened or changed: each Project adding from here that hasn't it and isn't already
 * waiting is marked waiting, and returned, so the caller queues one offer for each.
 */
function markOffered(sql: SqlStorage, number: number): number[] {
  return sql
    .exec<{ project_id: number }>(
      "INSERT INTO auto_add_waiting (number, project_id) SELECT ?, a.project_id FROM auto_add_projects a " +
        "WHERE NOT EXISTS (SELECT 1 FROM project_items m WHERE m.number = ? AND m.project_id = a.project_id) " +
        "ON CONFLICT DO NOTHING RETURNING project_id",
      number,
      number,
    )
    .toArray()
    .map((r) => r.project_id);
}

/**
 * A new sub-issue `number` of `parent` is offered to each Project holding the parent that hasn't it
 * and isn't already waiting on it (each judges "Auto-add sub-issues to project" itself): one row
 * read on project_items per Project holding the parent, as markChanged reads.
 */
function markSubOffered(
  sql: SqlStorage,
  number: number,
  parent: number,
): number[] {
  return sql
    .exec<{ project_id: number }>(
      "INSERT INTO auto_add_waiting (number, project_id) SELECT ?, p.project_id FROM project_items p " +
        "WHERE p.number = ? AND NOT EXISTS (SELECT 1 FROM project_items m WHERE m.number = ? AND m.project_id = p.project_id) " +
        "ON CONFLICT DO NOTHING RETURNING project_id",
      number,
      parent,
      number,
    )
    .toArray()
    .map((r) => r.project_id);
}

/**
 * An offer runs: no longer waiting, so a change made during its call is offered again. Whether to make
 * the call: the Project adds from here, or holds the issue's parent, and hasn't the issue. It isn't
 * asked whether the offer was waiting, since a try after one whose call failed finds it taken.
 */
function takeOffer(
  sql: SqlStorage,
  number: number,
  projectId: number,
): boolean {
  sql.exec(
    "DELETE FROM auto_add_waiting WHERE number = ? AND project_id = ?",
    number,
    projectId,
  );
  return (
    sql
      .exec(
        "SELECT 1 WHERE NOT EXISTS (SELECT 1 FROM project_items WHERE number = ?1 AND project_id = ?2) " +
          "AND (EXISTS (SELECT 1 FROM auto_add_projects WHERE project_id = ?2) " +
          "OR EXISTS (SELECT 1 FROM issues i JOIN project_items m ON m.number = i.parent AND m.project_id = ?2 WHERE i.number = ?1))",
        number,
        projectId,
      )
      .toArray().length > 0
  );
}

export type { ItemStatus, Listed, ListedPage, Membership };
export {
  anyMember,
  carrying,
  holdersAfter,
  markWaiting,
  markSubOffered,
  projectsOf,
  issuesNamedBy,
  linkedPulls,
  projectItemsMigrations as migrations,
  join,
  leave,
  markChanged,
  memberships,
  rejoin,
  selectAutoAdds,
  selectProjects,
  setAutoAdd,
  endAutoAdds,
  countAutoAddsBut,
  markOffered,
  take,
  takeOffer,
};

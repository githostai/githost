// open_values (projects migration 0017): each open item's column in each single-select and iteration
// field, kept by triggers and filled a page at a time, against the same thing derived afresh.
import type { DurableObjectState, SqlStorage } from "@cloudflare/workers-types";
import { env } from "cloudflare:workers";
import { runInDurableObject } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import type { ProjectDomain } from "../src/projects/projects-domain.ts";
import * as ProjectsOps from "../src/projects/projects-ops.ts";
import type * as Projects from "../src/projects/projects.ts";
import * as ProjectsSql from "../src/projects/projects-sql.ts";
import { rowsOf } from "./rows-of.ts";

/** An item archived or restored, its burn-up tree written: what the ops around setArchived do. */
function archiveOne(
  sql: SqlStorage,
  itemId: number,
  archivedAt: number | null,
  at: number,
): void {
  const tree: ProjectsSql.TreeChange[] = [];
  ProjectsSql.setArchived(sql, itemId, archivedAt, at, tree);
  ProjectsSql.addToTree(sql, tree);
}

const CREATOR = { id: 1, login: "p1", type: "User" } as const;
const option = (id: string) => ({
  id,
  name: id,
  color: "GRAY" as const,
  description: "",
});
const iteration = (id: string, day: string) => ({
  id,
  title: id,
  startDate: day,
  duration: 7,
});

/** Run `act` on a Project object of its own, built with no route called, so no alarm is set. */
const inProject = <T>(name: string, act: (sql: SqlStorage) => T): Promise<T> =>
  runInDurableObject(
    env.ProjectDomain.getByName(name),
    (o: ProjectDomain, _state: DurableObjectState) => {
      if (!o.schema.built()) {
        o.schema.build();
        ProjectsSql.insertProject(
          o.sql,
          {
            id: 1,
            ownerId: 1,
            ownerLogin: "p1",
            ownerType: "User",
            number: 1,
            title: "Columns",
            creator: CREATOR,
            template: null,
          },
          1,
        );
      }
      return act(o.sql);
    },
  );

const select = (sql: SqlStorage, name: string, options: readonly string[]) =>
  ProjectsSql.insertField(
    sql,
    {
      name,
      dataType: "SINGLE_SELECT",
      options: options.map(option),
      iteration: null,
    },
    1,
  );

function draft(sql: SqlStorage, title: string): number {
  return ProjectsSql.insertItem(
    sql,
    ProjectsSql.takeItemId(sql),
    { type: "DraftIssue", draft: { title, body: "", assignees: [] } },
    CREATOR,
    1,
  );
}

type Row = {
  field_id: number;
  value: string;
  position: number;
  item_id: number;
};

/** What open_values should hold, from the items and values themselves. */
const derived = (sql: SqlStorage): Row[] =>
  sql
    .exec<Row>(
      "SELECT f.field_id, coalesce(v.text, '') AS value, i.position, i.item_id FROM fields f JOIN items i " +
        "LEFT JOIN item_values v ON v.item_id = i.item_id AND v.field_id = f.field_id " +
        "WHERE f.data_type IN ('SINGLE_SELECT', 'ITERATION') AND i.archived_at IS NULL " +
        "ORDER BY 1, 2, 3, 4",
    )
    .toArray();

const kept = (sql: SqlStorage): Row[] =>
  sql
    .exec<Row>(
      "SELECT field_id, value, position, item_id FROM open_values ORDER BY 1, 2, 3, 4",
    )
    .toArray();

const key = (r: Row): string =>
  [r.field_id, r.value, r.position, r.item_id].join("|");

/** Every row kept is right; with nothing left to fill, none is missing; the counts are the rows'. */
function agrees(sql: SqlStorage, when: string): void {
  const gone = new Set(
    sql
      .exec<{ field_id: number }>(
        "SELECT field_id FROM open_fields WHERE state = 'clearing'",
      )
      .toArray()
      .map((r) => r.field_id),
  );
  const rows = kept(sql);
  const live = rows.filter((r) => !gone.has(r.field_id)).map(key);
  const want = derived(sql).map(key);
  if (ProjectsSql.openValuesPending(sql)) {
    const right = new Set(want);
    expect(
      live.filter((r) => !right.has(r)),
      when,
    ).toEqual([]);
  } else expect(live, when).toEqual(want);
  const counted = new Map<string, number>();
  for (const r of rows) {
    const k = r.field_id + "|" + r.value;
    counted.set(k, (counted.get(k) ?? 0) + 1);
  }
  const counts = sql
    .exec<{ k: string; n: number }>(
      "SELECT field_id || '|' || value AS k, n FROM open_value_counts WHERE n != 0",
    )
    .toArray();
  expect(new Map(counts.map((c) => [c.k, c.n])), when).toEqual(counted);
}

function fillAll(sql: SqlStorage): number {
  let pages = 0;
  while (ProjectsSql.openValuesPending(sql)) {
    ProjectsSql.fillOpenValues(sql);
    if (++pages > 1000) throw new Error("the fill doesn't end");
  }
  return pages;
}

/** How many values it has stored for a field, whatever a read gives. */
const valuesOf = (sql: SqlStorage, fieldId: number): number =>
  sql.exec("SELECT 1 FROM item_values WHERE field_id = ?", fieldId).toArray()
    .length;

/** A small seeded generator (mulberry32): the same run every time. */
function random(seed: number): (n: number) => number {
  let a = seed;
  return (n) => {
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) % n;
  };
}

describe("open_values: each open item's column in each field", () => {
  it("holds what the items and values say through every kind of write, between the fill's pages too", async () => {
    await inProject("open-values-writes", (sql) => {
      const status = select(sql, "Phase", ["a", "b", "c"]);
      const sprint = ProjectsSql.insertField(
        sql,
        {
          name: "Sprint",
          dataType: "ITERATION",
          options: [],
          iteration: {
            startDay: 1,
            duration: 7,
            iterations: [
              iteration("s1", "2026-12-07"),
              iteration("s2", "2026-12-14"),
            ],
          },
        },
        1,
      );
      const items = Array.from({ length: 1200 }, (_, i) =>
        draft(sql, "Item " + String(i)),
      );
      // As an older Project comes to the migration: nothing filled.
      sql.exec("DELETE FROM open_values");
      sql.exec("DELETE FROM open_value_counts");
      sql.exec("UPDATE open_fields SET state = 'filling', after = 0");
      const next = random(7);
      const archived = new Set<number>();
      for (let step = 0; step < 600; step++) {
        const id = items[next(items.length)] ?? 0;
        const what = next(9);
        if (what === 0) items.push(draft(sql, "More " + String(step)));
        else if (what === 1) {
          ProjectsSql.deleteItem(sql, id);
          items.splice(items.indexOf(id), 1);
          archived.delete(id);
        } else if (what === 2) {
          const back = archived.has(id);
          archiveOne(sql, id, back ? null : step + 2, step + 2);
          if (back) archived.delete(id);
          else archived.add(id);
        } else if (what === 3) {
          const after = items[next(items.length)];
          ProjectsSql.moveItem(sql, id, after === id ? undefined : after);
        } else if (what === 4)
          ProjectsSql.setValue(sql, id, status, undefined, step);
        else if (what < 7)
          ProjectsSql.setValue(
            sql,
            id,
            status,
            { kind: "option", text: ["a", "b", "c"][next(3)] ?? "a" },
            step,
          );
        else
          ProjectsSql.setValue(
            sql,
            id,
            sprint,
            { kind: "iteration", text: next(2) === 0 ? "s1" : "s2" },
            step,
          );
        if (step % 60 === 59) ProjectsSql.fillOpenValues(sql);
        if (step % 20 === 0) agrees(sql, "step " + String(step));
      }
      fillAll(sql);
      agrees(sql, "filled");

      const using = (value: string): number =>
        ProjectsSql.selectLiveItems(sql).filter((i) =>
          i.values.some((v) => v.kind === "option" && v.optionId === value),
        ).length;
      expect(using("b")).toBeGreaterThan(0);
      ProjectsSql.setOptions(sql, status, [option("a"), option("c")]);
      // Gone from every read at once, though its values go a page at a time.
      expect(using("b")).toBe(0);
      expect(ProjectsSql.fieldUse(sql, status).usedBy["b"]).toBeUndefined();
      ProjectsSql.fillOpenValues(sql);
      agrees(sql, "an option removed, not all cleared");
      fillAll(sql);
      expect(
        sql
          .exec(
            "SELECT 1 FROM item_values WHERE field_id = ? AND text = 'b'",
            status,
          )
          .toArray(),
      ).toEqual([]);
      agrees(sql, "an option removed");
      ProjectsSql.setIterations(sql, sprint, {
        startDay: 1,
        duration: 7,
        iterations: [iteration("s2", "2026-12-14")],
      });
      fillAll(sql);
      agrees(sql, "an iteration removed");
      const late = select(sql, "Late", ["x"]);
      const first = items[0] ?? 0;
      ProjectsSql.setValue(sql, first, late, { kind: "option", text: "x" }, 1);
      agrees(sql, "a new field, not filled");
      fillAll(sql);
      agrees(sql, "a new field, filled");
      ProjectsSql.deleteField(sql, status, 2, CREATOR);
      draft(sql, "While clearing");
      agrees(sql, "a field deleted, not cleared");
      fillAll(sql);
      agrees(sql, "a field deleted, cleared");
      expect(valuesOf(sql, status)).toBeGreaterThan(0);
      ProjectsSql.endField(sql, status);
      fillAll(sql);
      expect(valuesOf(sql, status)).toBe(0);
    });
  });

  // 1,100 items, so its open_values take three pages to clear: restored after none, one and all of them.
  it.each([0, 1, 99])(
    "has a deleted field's again once it's restored, %i pages into its clearing",
    async (pages) => {
      await inProject("open-values-restored-" + String(pages), (sql) => {
        const phase = select(sql, "Phase", ["a", "b", "c"]);
        const tags = ProjectsSql.insertField(
          sql,
          {
            name: "Tags",
            dataType: "MULTI_SELECT",
            options: ["x", "y"].map(option),
            iteration: null,
          },
          1,
        );
        const note = ProjectsSql.insertField(
          sql,
          { name: "Note", dataType: "TEXT", options: [], iteration: null },
          1,
        );
        const items = Array.from({ length: 1100 }, (_, i) =>
          draft(sql, "Item " + String(i)),
        );
        items.forEach((id, i) => {
          const text = ["a", "b", "c"][i % 3] ?? "a";
          ProjectsSql.setValue(sql, id, phase, { kind: "option", text }, 1);
          ProjectsSql.setValue(
            sql,
            id,
            tags,
            { kind: "options", text: '["x","y"]' },
            1,
          );
          ProjectsSql.setValue(sql, id, note, { kind: "text", text: "n" }, 1);
        });
        fillAll(sql);
        const fields = [phase, tags, note];
        const seen = () =>
          ProjectsSql.selectLiveItems(sql).map((i) => [
            i.itemId,
            i.values.map((v) =>
              v.kind === "option"
                ? v.optionId
                : v.kind === "options"
                  ? v.optionIds.join()
                  : v.kind,
            ),
          ]);
        // An option of each removed just before, with the values naming it still to be cleared.
        ProjectsSql.setOptions(sql, phase, [option("a"), option("c")]);
        ProjectsSql.setOptions(sql, tags, [option("y")]);
        const was = seen();
        for (const f of fields) ProjectsSql.deleteField(sql, f, 2, CREATOR);
        expect(ProjectsSql.countFields(sql)).toBe(0);
        const none = items.map((id) => [id, []]);
        expect(seen()).toEqual(none);
        for (let i = 0; i < pages; i++) ProjectsSql.fillOpenValues(sql);
        expect(seen()).toEqual(none);
        // Meanwhile one moves, one is archived, one goes, and one comes.
        const [first = 0, second = 0, third = 0] = items;
        ProjectsSql.moveItem(sql, first, items[700]);
        archiveOne(sql, second, 3, 3);
        ProjectsSql.deleteItem(sql, third);
        const late = draft(sql, "Late");
        for (const f of fields)
          ProjectsSql.restoreField(sql, f, "R" + String(f), 4);
        const back = new Map(was.map(([id, v]) => [id, v]));
        const want = ProjectsSql.selectLiveItems(sql).map((i) => [
          i.itemId,
          i.itemId === late ? [] : back.get(i.itemId),
        ]);
        expect(want).toHaveLength(1099);
        expect(seen()).toEqual(want);
        agrees(sql, "restored, not filled");
        ProjectsSql.setValue(
          sql,
          late,
          phase,
          { kind: "option", text: "a" },
          5,
        );
        ProjectsSql.fillOpenValues(sql);
        agrees(sql, "restored, one page on");
        fillAll(sql);
        agrees(sql, "restored, filled");
        expect(
          sql
            .exec(
              "SELECT 1 FROM item_values WHERE text IN ('b', '[\"x\",\"y\"]')",
            )
            .toArray(),
        ).toEqual([]);
        expect(ProjectsSql.selectFields(sql).map((f) => f.position)).toEqual([
          1, 2, 3,
        ]);
        archiveOne(sql, second, null, 6);
        agrees(sql, "unarchived");
      });
    },
  );

  it("keeps a deleted field's value of an issue deleted meanwhile, until the field goes for good", async () => {
    await inProject("open-values-aside", (sql) => {
      const phase = select(sql, "Phase", ["a"]);
      const issue = (number: number): number => {
        const id = draft(sql, "Issue " + String(number));
        sql.exec(
          "UPDATE items SET content_type = 'Issue', repo_id = 9, number = ? WHERE item_id = ?",
          number,
          id,
        );
        ProjectsSql.setValue(sql, id, phase, { kind: "option", text: "a" }, 1);
        return id;
      };
      const [one, two] = [issue(1), issue(2)];
      const back = (number: number) => {
        const item = ProjectsSql.selectDeleted(sql, 9, number)?.item;
        if (item === undefined) throw new Error("not kept");
        ProjectsSql.takeBack(sql, item);
        ProjectsSql.dropDeleted(sql, 9, number, 2);
      };
      const values = (id: number) =>
        ProjectsSql.selectLiveItems(sql).find((i) => i.itemId === id)?.values;
      ProjectsSql.setAside(sql, 9, 1, 2);
      ProjectsSql.setAside(sql, 9, 2, 2);
      ProjectsSql.deleteField(sql, phase, 3, CREATOR);
      fillAll(sql);
      back(1);
      expect(values(one)).toEqual([]);
      ProjectsSql.restoreField(sql, phase, "Phase", 4);
      expect(values(one)).toEqual([
        { fieldId: phase, kind: "option", optionId: "a" },
      ]);
      ProjectsSql.deleteField(sql, phase, 5, CREATOR);
      ProjectsSql.endField(sql, phase);
      fillAll(sql);
      expect(valuesOf(sql, phase)).toBe(0);
      expect(ProjectsSql.selectDeleted(sql, 9, 2)?.item?.values).toEqual([]);
      back(2);
      expect(values(two)).toEqual([]);
      expect(ProjectsSql.selectDeletedFields(sql)).toEqual([]);
    });
  });

  it("keeps the order through moves into one spot, spreading only what's near", async () => {
    await inProject("open-values-moves", (sql) => {
      select(sql, "Phase", ["a"]);
      const items = Array.from({ length: 600 }, (_, i) =>
        draft(sql, "Item " + String(i)),
      );
      fillAll(sql);
      const order = [...items];
      const anchor = items[299] ?? 0;
      const next = random(11);
      for (let n = 0; n < 1500; n++) {
        const id = order[next(order.length)] ?? 0;
        if (id === anchor) continue;
        ProjectsSql.moveItem(sql, id, anchor);
        order.splice(order.indexOf(id), 1);
        order.splice(order.indexOf(anchor) + 1, 0, id);
      }
      expect(
        sql
          .exec<{ item_id: number }>(
            "SELECT item_id FROM items ORDER BY position, item_id",
          )
          .toArray()
          .map((r) => r.item_id),
      ).toEqual(order);
      agrees(sql, "moved");
    });
  });

  it("writes a few rows for a change to one item", async () => {
    const name = "open-values-rows";
    let status = 0;
    let id = 0;
    await inProject(name, (sql) => {
      status = select(sql, "Phase", ["a", "b"]);
      for (let i = 0; i < 50; i++) id = draft(sql, "Item " + String(i));
      fillAll(sql);
      ProjectsSql.setValue(sql, id, status, { kind: "option", text: "a" }, 1);
    });
    const cost = async (act: (sql: SqlStorage) => void) =>
      rowsOf(env.ProjectDomain.getByName(name), () => inProject(name, act));
    const set = await cost((sql) =>
      ProjectsSql.setValue(sql, id, status, { kind: "option", text: "b" }, 2),
    );
    const move = await cost((sql) => ProjectsSql.moveItem(sql, id, undefined));
    const archive = await cost((sql) => archiveOne(sql, id, 3, 3));
    const restore = await cost((sql) => archiveOne(sql, id, null, 4));
    // The value's row, its place in the index, and the two columns' counts. Archiving or restoring
    // also moves the item's one logged change in or out of the burn-up's tree: a row at each of its
    // 11 levels, each read as it's added to (#483).
    const TREE = 11;
    expect(set.written).toBeLessThanOrEqual(4);
    expect(move.written).toBeLessThanOrEqual(4);
    expect(archive.written).toBeLessThanOrEqual(6 + TREE);
    expect(restore.written).toBeLessThanOrEqual(5 + TREE);
    expect(Math.max(set.read, move.read)).toBeLessThanOrEqual(10);
    expect(archive.read).toBeLessThanOrEqual(10 + TREE);
  });

  // ---- a board read from them (projects-ops.ts boardInOrder) ----

  const ASK: Projects.GridQuery = {
    layout: "board",
    filter: null,
    sortBy: null,
    groupBy: null,
    verticalGroupBy: null,
    perCell: 25,
    page: { groups: { after: null } },
    slice: null,
    sliceBy: null,
    fieldSums: null,
    visibleFields: null,
  };

  /** View 1's board by `field`, for someone in the Project whose Tenant answers with `readable`. */
  const board = (
    sql: SqlStorage,
    field: number,
    readable: () => number[],
    ask: Partial<Projects.GridQuery> = {},
  ): Promise<Projects.Grid> => {
    const ports: Partial<ProjectsOps.ProjectPorts> = {
      standing: () =>
        Promise.resolve({
          standing: "owner",
          readable: readable(),
          unasked: [],
          teams: [],
          cap: null,
          membersOnly: null,
          rolesEndedAt: 0,
        }),
    };
    return ProjectsOps.grid(
      {
        sql,
        ports: ports as ProjectsOps.ProjectPorts,
        caller: CREATOR,
        now: Date.parse("2026-12-19T12:00:00Z"),
      } as ProjectsOps.ProjectContext,
      1,
      { ...ASK, verticalGroupBy: [field], ...ask },
    );
  };

  const firstView = (sql: SqlStorage): void => {
    ProjectsSql.insertView(
      sql,
      {
        name: "View 1",
        layout: "board",
        filter: null,
        visibleFields: [],
        sortBy: [],
        groupBy: [],
        verticalGroupBy: [],
        sliceBy: null,
        fieldSums: { fields: [], count: false },
        roadmap: {
          startField: null,
          targetField: null,
          zoom: "month",
          markers: [],
        },
        columns: { limits: {}, hidden: [] },
        creator: CREATOR,
      },
      1,
    );
  };

  /** An issue of repository `repoId` on the Project. */
  function issueOf(sql: SqlStorage, repoId: number, number: number): number {
    const facts: Projects.ContentFacts = {
      repoId,
      owner: "p1",
      repo: "r" + String(repoId),
      number,
      isPull: false,
      title: "Issue " + String(number),
      state: "open",
      stateReason: null,
      merged: false,
      type: null,
      author: null,
      assignees: [],
      labels: [],
      milestone: null,
      parent: null,
      parentTitle: null,
      draft: false,
      linkedPulls: [],
      reviewers: [],
      subIssues: { total: 0, completed: 0 },
      createdAt: 1,
      updatedAt: 1,
      closedAt: null,
    };
    return ProjectsSql.insertItem(
      sql,
      ProjectsSql.takeItemId(sql),
      { type: "Issue", facts },
      CREATOR,
      1,
    );
  }

  it("never counts an item its caller can't read in its column, though it's added while the caller's reach is asked", async () => {
    await inProject("open-values-race", async (sql) => {
      firstView(sql);
      const phase = select(sql, "Phase", ["a", "b"]);
      const put = (repoId: number, number: number) =>
        ProjectsSql.setValue(
          sql,
          issueOf(sql, repoId, number),
          phase,
          { kind: "option", text: "a" },
          1,
        );
      put(1, 1);
      put(1, 2);
      fillAll(sql);
      const counts = (g: Projects.Grid) =>
        Object.fromEntries(g.columns.map((c) => [c.key, c.count]));
      // Past the page: the card drawn is the first, so only the count could tell.
      const added = await board(
        sql,
        phase,
        () => {
          put(2, 1);
          return [1];
        },
        { perCell: 1 },
      );
      expect(counts(added)).toEqual({ none: 1, a: 2, b: 0 });
      // Someone who reads both sees it where it is.
      expect(counts(await board(sql, phase, () => [1, 2]))).toEqual({
        none: 0,
        a: 3,
        b: 0,
      });
    });
  });

  it("draws cards in at most 51 of an iteration field's columns, and only the asked one's when more are loaded", async () => {
    const name = "open-values-iterations";
    const DAY = 86_400_000;
    const day = (week: number): string =>
      new Date(Date.parse("2026-12-14T00:00:00Z") + week * 7 * DAY)
        .toISOString()
        .slice(0, 10);
    // 140 weeks over, the one running, and 9 to come, each with 30 items; 30 more with none.
    const weeks = Array.from({ length: 150 }, (_, i) => i - 140);
    let sprint = 0;
    await inProject(name, (sql) => {
      firstView(sql);
      sprint = ProjectsSql.insertField(
        sql,
        {
          name: "Sprint",
          dataType: "ITERATION",
          options: [],
          iteration: {
            startDay: 1,
            duration: 7,
            iterations: weeks.map((w) => iteration("w" + String(w), day(w))),
          },
        },
        1,
      );
      for (let n = 0; n < 30; n++) {
        draft(sql, "None");
        for (const w of weeks)
          ProjectsSql.setValue(
            sql,
            draft(sql, "Week " + String(w)),
            sprint,
            { kind: "iteration", text: "w" + String(w) },
            1,
          );
      }
      fillAll(sql);
    });
    const read = async (ask: Partial<Projects.GridQuery>) => {
      const got: Projects.Grid[] = [];
      const { read: rows } = await rowsOf(
        env.ProjectDomain.getByName(name),
        () =>
          inProject(name, async (sql) => {
            ProjectsSql.forget(sql);
            got.push(await board(sql, sprint, () => [], ask));
          }),
      );
      const [grid] = got;
      if (grid === undefined) throw new Error("no board");
      return { grid, rows };
    };
    const { grid, rows } = await read({});
    const cells = grid.groups[0]?.cells ?? [];
    expect(grid.total).toBe(151 * 30);
    expect(cells.map((c) => c.count)).toEqual(weeks.map(() => 30).concat(30));
    const drawn = cells.filter((c) => c.rows.length > 0).map((c) => c.column);
    expect(new Set(drawn)).toEqual(
      new Set(["none", ...weeks.filter((w) => w >= -40).map((w) => "w" + w)]),
    );
    expect(drawn.length).toBe(51);
    expect(rows).toBeLessThanOrEqual(40 + 3 * 151 + 10 * 51 * 25);

    // A column counted and not drawn gives its cards when asked, from its first.
    const oldest = cells.find((c) => c.column === "w-140");
    expect(oldest?.rows).toEqual([]);
    const more = await read({
      page: {
        cell: { group: "all", column: "w-140", after: oldest?.after ?? "" },
      },
    });
    const [cell] = more.grid.groups[0]?.cells ?? [];
    expect(cell?.rows.length).toBe(25);
    expect(more.grid.columns.length).toBe(151);
    // A column's count and its iteration's choice, and two to read an older iteration's title.
    expect(more.rows).toBeLessThanOrEqual(40 + 4 * 151 + 10 * 25);
    const last = await read({
      page: {
        cell: { group: "all", column: "w-140", after: cell?.after ?? "" },
      },
    });
    const [rest] = last.grid.groups[0]?.cells ?? [];
    expect([rest?.rows.length, rest?.after]).toEqual([5, null]);
  });
});

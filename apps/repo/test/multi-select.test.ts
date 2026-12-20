// A multi-select field: an item holds any of its options, and is under each. What it stores, and the
// migration that made room for it.
import type { DurableObjectState, SqlStorage } from "@cloudflare/workers-types";
import { env } from "cloudflare:workers";
import { runInDurableObject } from "cloudflare:test";
import { applyAspectMigrations } from "@githost/lib/migrate";
import { beforeAll, describe, expect, it } from "vitest";
import type { ProjectDomain } from "../src/projects/projects-domain.ts";
import type * as Projects from "../src/projects/projects.ts";
import * as ProjectsSql from "../src/projects/projects-sql.ts";
import { addAccount, applyDirectory } from "./directory.ts";
import { TEST_KEYS } from "./keys.ts";
import { testSeal } from "./seal.ts";

const OWNER = 6301;
const CREATOR = { id: OWNER, login: "m6301", type: "User" } as const;

const owner = (): Promise<string> =>
  testSeal({
    iss: "auth",
    key: TEST_KEYS.authPrivate,
    sub: {
      kind: "user",
      id: OWNER,
      login: CREATOR.login,
      owner: null,
      chain: [],
      token: null,
      session: null,
      credential: { kind: "signed-in" },
      grantVersion: null,
    },
  });

async function send(
  stub: { fetch(url: string, init: RequestInit): Promise<Response> },
  token: string,
  method: string,
  path: string,
  body?: unknown,
): Promise<{ status: number; body: unknown }> {
  const res = await stub.fetch("https://do.local" + path, {
    method,
    headers: {
      Authorization: "Bearer " + token,
      "Content-Type": "application/json",
    },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  const text = await res.text();
  return { status: res.status, body: text === "" ? null : JSON.parse(text) };
}

const tenant = () => env.TenantDomain.getByName("t" + String(OWNER)) as never;
const projectOf = (id: number) =>
  env.ProjectDomain.getByName("p" + String(id)) as never;

async function ask<T>(
  id: number,
  method: string,
  path: string,
  body?: unknown,
): Promise<T> {
  const r = await send(projectOf(id), await owner(), method, path, body);
  if (r.status >= 300)
    throw new Error(String(r.status) + " " + JSON.stringify(r.body));
  return r.body as T;
}

beforeAll(async () => {
  await applyDirectory(env.directory);
  await addAccount(env.directory, { id: OWNER, login: CREATOR.login });
  const token = await testSeal({
    iss: "auth",
    key: TEST_KEYS.authPrivate,
    sub: { kind: "service", purpose: "construct", anonymous: true },
  });
  await send(tenant(), token, "POST", "/", {
    tenantId: OWNER,
    kind: "User",
    firstOwner: null,
  });
});

interface Made {
  readonly id: number;
  readonly fieldId: number;
  /** An option's id by its name. */
  readonly option: (name: string) => string;
  /** The four drafts: both areas, Web, API, none. */
  readonly items: readonly number[];
}

async function make(title: string): Promise<Made> {
  const made = await send(tenant(), await owner(), "POST", "/projects", {
    title,
    ownerLogin: CREATOR.login,
  });
  const { id } = made.body as Projects.ProjectVal;
  const { field } = await ask<Projects.FramedField>(id, "POST", "/fields", {
    name: "Areas",
    dataType: "MULTI_SELECT",
    options: ["Web", "API", "Docs"].map((name) => ({ name, color: "BLUE" })),
  });
  const items: number[] = [];
  for (const areas of [["API", "web"], ["Web"], "API", null]) {
    const { item } = await ask<Projects.FramedItem>(id, "POST", "/drafts", {
      title: "Draft " + String(items.length),
    });
    items.push(item.itemId);
    if (areas !== null)
      await ask(id, "PATCH", "/items/" + String(item.itemId), {
        named: [{ field: "areas", value: areas }],
      });
  }
  return {
    id,
    fieldId: field.fieldId,
    option: (name) => field.options.find((o) => o.name === name)?.id ?? "",
    items,
  };
}

/** Each item's options in `fieldId`, in the Project's order; undefined for one with none. */
const held = async (
  id: number,
  fieldId: number,
): Promise<(readonly string[] | undefined)[]> =>
  (await ask<Projects.FramedItems>(id, "GET", "/items")).page.rows.map((i) => {
    const v = i.values.find((x) => x.fieldId === fieldId);
    return v?.kind === "options" ? v.optionIds : undefined;
  });

describe("a multi-select field", () => {
  it("holds any of its options, by name or id, once each; none clears it", async () => {
    const { id, fieldId, option, items } = await make("Holding");
    const [web, api, docs] = ["Web", "API", "Docs"].map(option);
    expect(await held(id, fieldId)).toEqual([
      [api, web],
      [web],
      [api],
      undefined,
    ]);
    const set = async (value: unknown, holds?: unknown) =>
      (
        await send(
          projectOf(id),
          await owner(),
          "PATCH",
          "/items/" + String(items[3]),
          {
            values: [{ fieldId, value }],
            ...(holds === undefined
              ? {}
              : { holds: [{ fieldId, value: holds }] }),
          },
        )
      ).status;
    expect(await set({ optionIds: [docs, web, docs] })).toBe(200);
    expect((await held(id, fieldId))[3]).toEqual([docs, web]);
    // What it holds is the same in any order; something else is a conflict.
    expect(await set({ optionIds: [api] }, { optionIds: [web, docs] })).toBe(
      200,
    );
    expect(await set({ optionIds: [web] }, { optionIds: [web, docs] })).toBe(
      409,
    );
    expect(await set({ optionIds: [web, "nope"] })).toBe(422);
    expect(await set({ optionId: web })).toBe(422);
    expect(await set({ raw: "nope" })).toBe(422);
    expect((await held(id, fieldId))[3]).toEqual([api]);
    // As a form sends it, and says what it held: one string, a comma between, in any order.
    expect(await set({ raw: `${web},${docs}` }, { raw: api })).toBe(200);
    expect(await set({ raw: api }, { raw: `${docs},${web}` })).toBe(200);
    expect(await set({ raw: web }, { raw: `${docs},${web}` })).toBe(409);
    expect(await set({ optionIds: [] })).toBe(200);
    expect((await held(id, fieldId))[3]).toBeUndefined();
  });

  it("puts an item under each of its options, and finds it by any", async () => {
    const { id, fieldId } = await make("Grouped");
    const grid = (query: string) =>
      ask<Projects.Grid>(id, "GET", "/views/1/grid" + query);
    const groups = await grid("?groupBy=" + String(fieldId));
    expect(groups.groups.map((g) => [g.name, g.count])).toEqual([
      ["No Areas", 1],
      ["Web", 2],
      ["API", 2],
      ["Docs", 0],
    ]);
    const found = async (filter: string): Promise<number> =>
      (await grid("?filter=" + encodeURIComponent(filter))).total;
    expect(await found("areas:web")).toBe(2);
    expect(await found("areas:web areas:api")).toBe(1);
    expect(await found("-areas:web")).toBe(2);
    expect(await found("no:areas")).toBe(1);
    expect(await found("has:areas")).toBe(3);
    // A board's columns hold each card once, so they aren't a multi-select's.
    const board = await send(projectOf(id), await owner(), "POST", "/views", {
      name: "By area",
      layout: "board",
      verticalGroupBy: [fieldId],
    });
    expect(board.status).toBe(422);
  });

  it("drops a removed option from every value at once, and from what's stored a page at a time", async () => {
    const { id, fieldId, option } = await make("Removed");
    const [web, api] = ["Web", "API"].map(option);
    await ask(id, "PATCH", "/fields/" + String(fieldId), {
      options: [{ id: api, name: "API", color: "RED", description: "" }],
    });
    const want = [[api], undefined, [api], undefined];
    expect(await held(id, fieldId)).toEqual(want);
    const stored = await runInDurableObject(
      env.ProjectDomain.getByName("p" + String(id)),
      (o: ProjectDomain, _state: DurableObjectState) => {
        expect(ProjectsSql.fieldUse(o.sql, fieldId)).toEqual({
          used: 2,
          usedBy: { [api ?? ""]: 2 },
        });
        while (ProjectsSql.openValuesPending(o.sql))
          ProjectsSql.fillOpenValues(o.sql);
        return o.sql
          .exec<{ text: string }>(
            "SELECT text FROM item_values WHERE field_id = ? ORDER BY item_id",
            fieldId,
          )
          .toArray()
          .map((r) => r.text);
      },
    );
    expect(stored).toEqual([JSON.stringify([api]), JSON.stringify([api])]);
    expect(stored.join()).not.toContain(web);
    expect(await held(id, fieldId)).toEqual(want);
  });

  it("is copied with its options and its drafts' values", async () => {
    const { id, option } = await make("Copied from");
    const made = await ask<Projects.ProjectVal>(id, "POST", "/copy", {
      ownerId: OWNER,
      ownerLogin: CREATOR.login,
      title: "Copied to",
      includeDrafts: true,
    });
    const { fields } = await ask<Projects.Framed>(made.id, "GET", "/fields");
    const field = fields.find((f) => f.name === "Areas");
    expect(field?.dataType).toBe("MULTI_SELECT");
    const [web, api] = ["Web", "API"].map(option);
    expect(await held(made.id, field?.fieldId ?? 0)).toEqual([
      [api, web],
      [web],
      [api],
      undefined,
    ]);
  });
});

describe("the migration that makes room for it", () => {
  it("keeps every value under its row, and the board's columns following them", async () => {
    await runInDurableObject(
      env.ProjectDomain.getByName("multi-select-migration"),
      (o: ProjectDomain, state: DurableObjectState) => {
        const { sql } = o;
        applyAspectMigrations(
          state.storage,
          ProjectsSql.migrations.filter((m) => m.version < 24),
        );
        sql.exec(
          "INSERT INTO items (item_id, content_type, facts, title, position, creator, created_at, updated_at) " +
            "VALUES (1, 'DraftIssue', '{}', 'One', 1, '{}', 1, 1), (2, 'DraftIssue', '{}', 'Two', 2, '{}', 1, 1)",
        );
        sql.exec(
          "INSERT INTO fields (field_id, name, name_lc, data_type, position, created_at, updated_at) " +
            "VALUES (90, 'Size', 'size', 'SINGLE_SELECT', 90, 1, 1), (91, 'Cost', 'cost', 'NUMBER', 91, 1, 1)",
        );
        sql.exec(
          "INSERT INTO item_values (rowid, item_id, field_id, kind, text, number, updated_at) " +
            "VALUES (7, 1, 90, 'option', 's', NULL, 3), (12, 2, 91, 'number', NULL, 2.5, 4)",
        );
        ProjectsSql.fillOpenValues(sql);
        const values = (s: SqlStorage) =>
          s
            .exec("SELECT rowid AS id, * FROM item_values ORDER BY rowid")
            .toArray();
        const columns = (s: SqlStorage) =>
          s
            .exec<{ value: string; item_id: number }>(
              "SELECT value, item_id FROM open_values WHERE field_id = 90 ORDER BY item_id",
            )
            .toArray()
            .map((r) => [r.item_id, r.value]);
        const before = values(sql);
        expect(before).toHaveLength(2);
        expect(columns(sql)).toEqual([
          [1, "s"],
          [2, ""],
        ]);
        o.schema.build();
        expect(values(sql)).toEqual(before);
        expect(columns(sql)).toEqual([
          [1, "s"],
          [2, ""],
        ]);
        // Its triggers are back: set, changed and cleared.
        sql.exec(
          "INSERT INTO item_values (item_id, field_id, kind, text, updated_at) VALUES (2, 90, 'option', 'm', 5)",
        );
        sql.exec(
          "UPDATE item_values SET text = 'l' WHERE item_id = 1 AND field_id = 90",
        );
        expect(columns(sql)).toEqual([
          [1, "l"],
          [2, "m"],
        ]);
        sql.exec("DELETE FROM item_values WHERE field_id = 90");
        expect(columns(sql)).toEqual([
          [1, ""],
          [2, ""],
        ]);
      },
    );
  });
});

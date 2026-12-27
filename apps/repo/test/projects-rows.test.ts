// What a Project's routes cost in rows, on a Project with few items and with many: each route the
// Project serves, the Tenant's that makes one, and the Repo's that keep which Projects an issue is in,
// counted on the object that serves it alone (the others it calls are their own objects, with their
// own routes). Each stays inside what its route declares at both sizes. One whose rows grow with the
// Project's items is held to its cap, or listed in tests/system/rows.json's `grows` with why.
import { runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import type { DurableObjectState } from "@cloudflare/workers-types";
import type { Principal } from "@githost/lib/claims";
import { beforeAll, expect, it } from "vitest";
import * as Projects from "../src/projects/projects.ts";
import { PROJECT_ITEMS_ROUTES } from "../src/project-items/project-items-routes.ts";
import { PROJECTS_ROUTES } from "../src/projects/projects-routes.ts";
import { handleRepoService } from "../src/service.ts";
import { TENANT_ROUTES } from "../src/tenant/tenant-routes.ts";
import { addAccount, applyDirectory } from "./directory.ts";
import { TEST_KEYS } from "./keys.ts";
import { testSeal } from "./seal.ts";

const PERSON = 9601;
const ORG = 9604;
const READER = 9602;
/**
 * The Projects each route is measured on: few items and many, half of them with values, and many
 * items on a Project at its other limits (fields, options, views, collaborators, charts), with a
 * value in every field of a page of them. What a route reads past the largest is capped.
 */
interface Shape {
  readonly items: number;
  readonly wide: boolean;
}
const SHAPES: readonly Shape[] = [
  { items: 6, wide: false },
  { items: 120, wide: false },
  { items: 120, wide: true },
];

const person = (id: number): Principal => ({
  kind: "user",
  id,
  login: "p" + String(id),
  owner: null,
  chain: [],
  token: null,
  session: null,
  credential: { kind: "signed-in" },
  grantVersion: null,
});
const sealOf = (id: number): Promise<string> =>
  testSeal({ iss: "auth", key: TEST_KEYS.authPrivate, sub: person(id) });

interface Stub {
  fetch(url: string, init: RequestInit): Promise<Response>;
}
const tenantOf = (id: number): Stub =>
  env.TenantDomain.getByName("t" + String(id));
const repoOf = (id: number): Stub => env.RepoDomain.getByName("r" + String(id));
const projectOf = (id: number): Stub =>
  env.ProjectDomain.getByName("p" + String(id));

async function call<T>(
  stub: Stub,
  token: string | undefined,
  method: string,
  path: string,
  body?: unknown,
): Promise<T> {
  const res = await stub.fetch("https://do.local" + path, {
    method,
    headers: {
      ...(token === undefined ? {} : { Authorization: "Bearer " + token }),
      "Content-Type": "application/json",
    },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  const text = await res.text();
  if (res.status >= 300)
    throw new Error(
      method + " " + path + ": " + String(res.status) + " " + text,
    );
  return (text === "" ? null : JSON.parse(text)) as T;
}

async function fromAuth(
  tenantId: number,
  path: string,
  purpose: string,
  body: unknown,
) {
  const token = await testSeal({
    iss: "auth",
    key: TEST_KEYS.authPrivate,
    sub: { kind: "service", purpose, anonymous: true },
  });
  await call(tenantOf(tenantId), token, "POST", path, body);
}

let names = 0;
async function makeRepo(
  ownerId: number,
): Promise<{ id: number; name: string }> {
  const name = "rows-" + String(names++);
  const token = await testSeal({
    iss: "api",
    key: TEST_KEYS.apiPrivate,
    sub: { kind: "service", purpose: "create", on: await sealOf(PERSON) },
  });
  const res = await handleRepoService(
    new Request("https://repo/repos", {
      method: "POST",
      headers: {
        Authorization: "Bearer " + token,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        owner: { id: ownerId },
        name,
        visibility: "private",
      }),
    }),
    env,
  );
  const made: unknown = await res.json();
  if (res.status !== 201) throw new Error(JSON.stringify(made));
  return { id: Number(Reflect.get(Object(made), "repoId")), name };
}

/** The storage of the object behind `stub`, to tell its statements from others'. */
const sqlOf = (stub: Stub): Promise<object> =>
  runInDurableObject(
    stub as never,
    (_i: unknown, state: DurableObjectState) => state.storage.sql as object,
  );

interface Used {
  read: number;
  written: number;
}
interface Cursor {
  readonly rowsRead: number;
  readonly rowsWritten: number;
}

/**
 * Run `act` and count the rows each of `stubs` read and wrote on its own storage. They're named after
 * `act`, so one it makes can be counted too.
 */
async function rowsEach(
  stubs: () => readonly Stub[],
  act: () => Promise<unknown>,
): Promise<Used[]> {
  const proto = Object.getPrototypeOf(await sqlOf(tenantOf(ORG))) as object;
  const exec: unknown = Reflect.get(proto, "exec");
  if (typeof exec !== "function") throw new Error("no SqlStorage.exec");
  const byStorage = new Map<object, Cursor[]>();
  Reflect.set(proto, "exec", function (this: object, ...args: unknown[]) {
    const cursor = Reflect.apply(exec, this, args) as Cursor;
    byStorage.set(this, [...(byStorage.get(this) ?? []), cursor]);
    return cursor;
  });
  try {
    await act();
  } finally {
    Reflect.set(proto, "exec", exec);
  }
  const sqls = await Promise.all(stubs().map(sqlOf));
  return sqls.map((sql) => {
    const cs = byStorage.get(sql) ?? [];
    return {
      read: cs.reduce((s, c) => s + c.rowsRead, 0),
      written: cs.reduce((s, c) => s + c.rowsWritten, 0),
    };
  });
}

/** What each route reached, by its table's key, on each shape in turn. */
const measured = new Map<string, Used[]>();
const ZERO: Used = { read: 0, written: 0 };
function note(key: string, used: Used | undefined): void {
  measured.set(key, [...(measured.get(key) ?? []), used ?? ZERO]);
}

beforeAll(async () => {
  await applyDirectory(env.directory);
  for (const id of [PERSON, READER]) {
    await addAccount(env.directory, { id, login: "p" + String(id) });
    await fromAuth(id, "/", "construct", {
      tenantId: id,
      kind: "User",
      firstOwner: null,
    });
  }
  await addAccount(env.directory, { id: ORG, login: "rowsorg" });
  await env.directory
    .prepare("UPDATE accounts SET type = 'Organization' WHERE id = ?")
    .bind(ORG)
    .run();
  await fromAuth(ORG, "/", "construct", {
    tenantId: ORG,
    kind: "Organization",
    firstOwner: PERSON,
  });
  await fromAuth(ORG, "/replication/deliver", "replication", {
    stream: { kind: "account", id: ORG },
    events: [
      {
        type: "account/created",
        seq: 1,
        at: 0,
        accountId: ORG,
        login: "rowsorg",
        kind: "Organization",
        ownerId: null,
        name: "",
      },
    ],
  });
}, 120_000);

/** One shape's round: a Project of that shape, every listed route called once on it. */
async function round({ items: size, wide }: Shape): Promise<void> {
  const me = await sealOf(PERSON);
  const repo = await makeRepo(ORG);
  const R = repoOf(repo.id);
  const T = tenantOf(ORG);
  let made = 0;
  const [madeInTenant, madeInProject] = await rowsEach(
    () => [T, projectOf(made)],
    async () => {
      made = (
        await call<Projects.ProjectVal>(T, me, "POST", "/projects", {
          title: "Rows " + String(size),
          ownerLogin: "rowsorg",
        })
      ).id;
    },
  );
  note("TenantDomain POST /projects", madeInTenant);
  note("ProjectDomain POST /", madeInProject);
  const P = projectOf(made);
  const field = async (body: object) =>
    (await call<{ field: Projects.FieldVal }>(P, me, "POST", "/fields", body))
      .field;
  const sizeField = await field({
    name: "Size",
    dataType: "SINGLE_SELECT",
    options: ["S", "M", "L"].map((name) => ({
      name,
      color: "GRAY",
      description: "",
    })),
  });
  const points = await field({ name: "Points", dataType: "NUMBER" });
  // At its limits: fields up to MAX_FIELDS, each new one with MAX_OPTIONS options.
  const more: Projects.FieldVal[] = [];
  const had = wide
    ? (await call<Projects.Framed>(P, me, "GET", "/fields")).fields.length
    : 50;
  if (wide)
    for (let f = 0; had + more.length < 50; f++)
      more.push(
        await field({
          name: "Select " + String(f),
          dataType: "SINGLE_SELECT",
          options: Array.from({ length: 50 }, (_, o) => ({
            name: "O" + String(o),
            color: "GRAY",
            description: "",
          })),
        }),
      );
  const items: number[] = [];
  for (let i = 0; i < size; i++) {
    const { item } = await call<Projects.FramedItem>(P, me, "POST", "/drafts", {
      title: "Draft " + String(i),
    });
    items.push(item.itemId);
    if (wide && i < 100)
      await call(P, me, "PATCH", "/items/" + String(item.itemId), {
        values: [sizeField, ...more].map((f) =>
          f.dataType === "SINGLE_SELECT"
            ? {
                fieldId: f.fieldId,
                value: { optionId: f.options[0]?.id ?? "" },
              }
            : { fieldId: f.fieldId, value: { number: i } },
        ),
      });
    else if (i % 2 === 0)
      await call(P, me, "PATCH", "/items/" + String(item.itemId), {
        values: [
          {
            fieldId: sizeField.fieldId,
            value: { optionId: sizeField.options[i % 3]?.id ?? "" },
          },
          { fieldId: points.fieldId, value: { number: i } },
        ],
      });
  }
  const issues: number[] = [];
  for (let i = 0; i < 3; i++)
    issues.push(
      (
        await call<{ number: number }>(R, me, "POST", "/issues", {
          title: "Issue " + String(i),
          body: "",
        })
      ).number,
    );
  if (wide) {
    for (let v = 0; v < 48; v++)
      await call(P, me, "POST", "/views", {
        name: "View " + String(v),
        layout: v % 2 === 0 ? "table" : "board",
      });
    await call(P, me, "PUT", "/collaborators", {
      collaborators: Array.from({ length: 98 }, (_, c) => ({
        id: 20_000 + c,
        login: "c" + String(c),
        type: "User",
        role: "write",
      })),
    });
    for (let c = 0; c < 19; c++)
      await call(P, me, "POST", "/charts", {
        name: "Chart " + String(c),
        kind: "field",
        layout: "column",
        xField: sizeField.fieldId,
        groupField: null,
        sumField: points.fieldId,
        filter: null,
      });
    for (let a = 0; a < 19; a++) {
      const other = await makeRepo(ORG);
      await call(P, me, "POST", "/workflows/auto-add", {
        repoId: other.id,
        owner: "rowsorg",
        repo: other.name,
        filter: "is:issue",
        enabled: true,
      });
    }
  }
  // Awake, with its open items read once: what each route pays past that is its own.
  await call(P, me, "GET", "/views/1/items?first=5");
  await call(P, me, "GET", "/views/1/grid");

  const at = async (
    key: string,
    act: () => Promise<unknown>,
    also: Stub[] = [],
  ): Promise<Used[]> => {
    // A read once before: its own cost, not the kept copy's first read since a write dropped it.
    if (key.startsWith("GET ")) await act();
    const [own, ...others] = await rowsEach(() => [P, ...also], act);
    note("ProjectDomain " + key, own);
    return others;
  };
  const status = (
    await call<Projects.Framed>(P, me, "GET", "/fields")
  ).fields.find((f) => f.name === "Status");
  if (status === undefined) throw new Error("no Status");

  await at("GET /access", () => call(P, me, "GET", "/access"));
  await at("GET /assignable", () => call(P, me, "GET", "/assignable"));
  // As many teams as a Project may have, on the widest: each has a role there from here on.
  const teams: { readonly teamId: number; readonly role: "read" }[] = [];
  for (let i = 0; i < (wide ? Projects.MAX_TEAM_COLLABORATORS : 1); i++) {
    const { teamId } = await call<{ readonly teamId: number }>(
      T,
      me,
      "POST",
      "/reach/teams",
      {
        slug: `t-${String(made)}-${String(i)}`,
        name: `T${String(made)} ${String(i)}`,
      },
    );
    teams.push({ teamId, role: "read" });
  }
  await at("PUT /collaborators/teams", () =>
    call(P, me, "PUT", "/collaborators/teams", { teams }),
  );
  await at("PUT /collaborators", () =>
    call(P, me, "PUT", "/collaborators", {
      collaborators: [
        { id: READER, login: "p9602", type: "User", role: "read" },
      ],
    }),
  );
  await at("PUT /base-role", () =>
    call(P, me, "PUT", "/base-role", { role: "read" }),
  );
  await at("PATCH /", () =>
    call(P, me, "PATCH", "/", { shortDescription: "Measured" }),
  );
  await at("GET /fields/:fieldId(\\d+)", () =>
    call(P, me, "GET", "/fields/" + String(sizeField.fieldId)),
  );
  await at("PATCH /fields/:fieldId(\\d+)", () =>
    call(P, me, "PATCH", "/fields/" + String(sizeField.fieldId), {
      name: "Sizes",
    }),
  );
  await at("GET /items/:itemId(\\d+)", () =>
    call(P, me, "GET", "/items/" + String(items[0])),
  );
  await at("GET /items/texts", () =>
    call(P, me, "GET", "/items/texts?items=" + items.slice(0, 100).join(",")),
  );
  await at("PUT /items/:itemId(\\d+)/position", () =>
    call(P, me, "PUT", "/items/" + String(items[1]) + "/position", {
      after: null,
    }),
  );
  // GitHub's items(query:) and REST's q: a page of what the filter keeps, from the kept copy (githost#616).
  await at("GET /items", () =>
    call(
      P,
      me,
      "GET",
      "/items?whole=1&first=100&query=" +
        encodeURIComponent("is:open status:Todo"),
    ),
  );
  // As many cards dragged together as one write takes: each its value set, and placed.
  const stack = (
    await call<Projects.FramedItems>(
      P,
      me,
      "GET",
      "/items?first=" + String(Projects.MAX_PASTE),
    )
  ).page.rows;
  await at("POST /items/values", () =>
    call(P, me, "POST", "/items/values", {
      fieldId: status.fieldId,
      sets: stack.map((i, n) => {
        const held = i.values.find((v) => v.fieldId === status.fieldId);
        const was = held?.kind === "option" ? held.optionId : null;
        const next = status.options.find((o) => o.id !== was)?.id ?? null;
        return {
          itemId: i.itemId,
          value: next === null ? null : { raw: next },
          was: was === null ? null : { raw: was },
          after: n === 0 ? null : stack[n - 1]?.itemId,
        };
      }),
    }),
  );
  await at("POST /archive", () =>
    call(P, me, "POST", "/archive", { items: items.slice(-2), archived: true }),
  );
  await at("GET /workflows", () => call(P, me, "GET", "/workflows"));
  await at("PATCH /workflows/:workflowNumber(\\d+)", () =>
    call(P, me, "PATCH", "/workflows/1", { enabled: true, optionId: null }),
  );
  await at("PUT /workflows/auto-archive", () =>
    call(P, me, "PUT", "/workflows/auto-archive", {
      enabled: true,
      filter: "is:closed",
    }),
  );
  await at("GET /insights", () => call(P, me, "GET", "/insights"));
  await at("GET /template", () => call(P, me, "GET", "/template?drafts=1"));
  await at("GET /views/:viewNumber(\\d+)/grid", () =>
    call(P, me, "GET", "/views/1/grid"),
  );
  await at("GET /views/:viewNumber(\\d+)/page", () =>
    call(P, me, "GET", "/views/1/page"),
  );
  await at("GET /views/:viewNumber(\\d+)/roadmap", () =>
    call(P, me, "GET", "/views/1/roadmap"),
  );

  // Made, read, changed and deleted: a view, a chart.
  let view = 0;
  await at("POST /views", async () => {
    view = (
      await call<Projects.FramedView>(P, me, "POST", "/views", {
        name: "Board",
        layout: "board",
        filter: "size:S",
      })
    ).view.number;
  });
  await at("GET /views/:viewNumber(\\d+)", () =>
    call(P, me, "GET", "/views/" + String(view)),
  );
  // Changed and moved first, so every view's place is written: the most a view's change costs.
  await at("PATCH /views/:viewNumber(\\d+)", () =>
    call(P, me, "PATCH", "/views/" + String(view), {
      name: "Board, first",
      after: null,
    }),
  );
  await at("DELETE /views/:viewNumber(\\d+)", () =>
    call(P, me, "DELETE", "/views/" + String(view)),
  );
  let chart = 0;
  await at("POST /charts", async () => {
    chart = (
      await call<{ number: number }>(P, me, "POST", "/charts", {
        name: "By size",
        kind: "field",
        layout: "column",
        xField: status.fieldId,
        groupField: null,
        sumField: points.fieldId,
        filter: null,
      })
    ).number;
  });
  await at("PATCH /charts/:chartNumber(\\d+)", () =>
    call(P, me, "PATCH", "/charts/" + String(chart), { name: "Sized" }),
  );
  await at("DELETE /charts/:chartNumber(\\d+)", () =>
    call(P, me, "DELETE", "/charts/" + String(chart)),
  );

  // An issue added and taken away, and a draft that becomes one: the Repo's side counted too.
  let issueItem = 0;
  const [addedInRepo] = await at(
    "POST /items",
    async () => {
      issueItem = (
        await call<Projects.FramedItem>(P, me, "POST", "/items", {
          repoId: repo.id,
          owner: "rowsorg",
          repo: repo.name,
          number: issues[0],
        })
      ).item.itemId;
    },
    [R],
  );
  note("RepoDomain POST /project-items/:number(\\d+)", addedInRepo);
  const [toldInRepo] = await at(
    "PATCH /items/:itemId(\\d+)",
    () =>
      call(P, me, "PATCH", "/items/" + String(issueItem), {
        values: [
          {
            fieldId: status.fieldId,
            value: { optionId: status.options[1]?.id ?? "" },
          },
        ],
      }),
    [R],
  );
  note(
    "RepoDomain PUT /project-items/:number(\\d+)/:projectId(\\d+)",
    toldInRepo,
  );
  const [listed] = await rowsEach(
    () => [R],
    () => call(R, me, "GET", "/project-items/" + String(issues[0])),
  );
  note("RepoDomain GET /project-items/:number(\\d+)", listed);
  const [goneInRepo] = await at(
    "DELETE /items/:itemId(\\d+)",
    () => call(P, me, "DELETE", "/items/" + String(issueItem)),
    [R],
  );
  note(
    "RepoDomain DELETE /project-items/:number(\\d+)/:projectId(\\d+)",
    goneInRepo,
  );
  await at("POST /items/:itemId(\\d+)/convert", () =>
    call(P, me, "POST", "/items/" + String(items[2]) + "/convert", {
      repoId: repo.id,
      owner: "rowsorg",
      repo: repo.name,
    }),
  );

  // Linked, and adding from the repository by itself.
  await at("PUT /links/:repoId(\\d+)", () =>
    call(P, me, "PUT", "/links/" + String(repo.id)),
  );
  await at("DELETE /links/:repoId(\\d+)", () =>
    call(P, me, "DELETE", "/links/" + String(repo.id)),
  );
  let autoAdd = 0;
  const [autoInRepo] = await at(
    "POST /workflows/auto-add",
    async () => {
      const w = await call<Projects.FramedWorkflows>(
        P,
        me,
        "POST",
        "/workflows/auto-add",
        {
          repoId: repo.id,
          owner: "rowsorg",
          repo: repo.name,
          filter: "is:issue",
          enabled: true,
        },
      );
      autoAdd = w.autoAdds.at(-1)?.number ?? 0;
    },
    [R],
  );
  note("RepoDomain PUT /project-items/auto/:projectId(\\d+)", autoInRepo);
  await at("PATCH /workflows/auto-add/:autoAddNumber(\\d+)", () =>
    call(P, me, "PATCH", "/workflows/auto-add/" + String(autoAdd), {
      filter: "is:issue is:open",
      enabled: true,
    }),
  );
  await call(R, me, "POST", "/issues", { title: "Offered", body: "" });
  // Offered from the Repo's queue: what the Project pays to take it.
  await at("PUT /items/offer", async () => {
    for (let i = 0; i < 5; i++) await runAlarm(R);
  });
  const [unautoInRepo] = await at(
    "DELETE /workflows/auto-add/:autoAddNumber(\\d+)",
    () => call(P, me, "DELETE", "/workflows/auto-add/" + String(autoAdd)),
    [R],
  );
  note("RepoDomain DELETE /project-items/auto/:projectId(\\d+)", unautoInRepo);

  // A copy, then the field with every item's values, then the Project itself.
  await at("POST /copy", () =>
    call(P, me, "POST", "/copy", {
      ownerId: ORG,
      ownerLogin: "rowsorg",
      title: "Copied",
      includeDrafts: true,
    }),
  );
  await at("DELETE /fields/:fieldId(\\d+)", () =>
    call(P, me, "DELETE", "/fields/" + String(points.fieldId)),
  );
  await at("GET /fields/deleted", () => call(P, me, "GET", "/fields/deleted"));
  await at("POST /fields/:fieldId(\\d+)/restore", () =>
    call(P, me, "POST", "/fields/" + String(points.fieldId) + "/restore"),
  );
  // Deleted again, its values among those a copy and a delete read, then gone for good.
  await call(P, me, "DELETE", "/fields/" + String(points.fieldId));
  await at("DELETE /fields/:fieldId(\\d+)/deleted", () =>
    call(P, me, "DELETE", "/fields/" + String(points.fieldId) + "/deleted"),
  );
  // Its audit log copied to its owner first, as a Project's queue does before it can go.
  for (let i = 0; i < 20; i++) await runAlarm(P);
  await at("DELETE /", () => call(P, me, "DELETE", "/"));
}

async function runAlarm(stub: Stub): Promise<void> {
  const { runDurableObjectAlarm } = await import("cloudflare:test");
  await runDurableObjectAlarm(stub as never);
}

/** The routes measured here, by their key: each class's table. */
const ROUTES = new Map(
  [
    ...PROJECTS_ROUTES.map((r) => ["ProjectDomain", r] as const),
    ...PROJECT_ITEMS_ROUTES.map((r) => ["RepoDomain", r] as const),
    ...TENANT_ROUTES.map((r) => ["TenantDomain", r] as const),
  ].map(([cls, r]) => [cls + " " + r.method + " " + r.path, r] as const),
);

it("keeps each Project route within the rows it declares, on every shape", async () => {
  for (const shape of SHAPES) await round(shape);
  const over: string[] = [];
  for (const [key, uses] of measured) {
    const route = ROUTES.get(key);
    const declared = route?.rows;
    if (declared === undefined) {
      over.push(key + ": declares no rows");
      continue;
    }
    for (const [i, used] of uses.entries())
      if (used.read > declared.read || used.written > declared.written)
        over.push(
          key +
            " on " +
            JSON.stringify(SHAPES[i]) +
            ": " +
            JSON.stringify(used) +
            " past " +
            JSON.stringify(declared),
        );
  }
  expect(over).toEqual([]);
  expect(measured.size).toBe(53);
}, 900_000);

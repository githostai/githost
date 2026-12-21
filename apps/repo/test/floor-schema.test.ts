// The object floor's schema side (the wiki's What-githost-may-cost, rule 2; lib/migrate.ts Schema), measured in
// rows as Cloudflare bills them (cursor.rowsRead / rowsWritten, summed once each cursor is read):
// - a wake reads one row (`_schema`'s version) and writes none;
// - every request after it pays 0 rows for the schema;
// - an object nobody constructed builds nothing: it reads its empty `sqlite_master` and writes 0,
//   and is left with no tables;
// - a version that moved (a deploy's new migrations) applies them once and records the version.
//
// Before this (main 6cdc83225), each initContext read every `_migrations` row and scanned
// `sqlite_master` (docs/contributing/storage.md, Checked once per wake).
import { runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { reads, type Reads } from "@githost/directory/d1";
import type {
  DurableObjectState,
  DurableObjectStub,
  SqlStorage,
} from "@cloudflare/workers-types";
import { describe, expect, it } from "vitest";
import * as AuditSql from "@githost/lib/audit-sql";
import {
  applyAspectMigrations,
  type Migration,
  MigrationNameError,
  Schema,
} from "@githost/lib/migrate";
import { migrateUnderExport } from "../src/export/export-migrate.ts";
import * as ExportSql from "../src/export/export-sql.ts";
import * as CodespacesClaudeSql from "../src/codespaces/codespaces-claude-sql.ts";
import * as CodespacesSql from "../src/codespaces/codespaces-sql.ts";
import * as KeysSql from "../src/keys/keys-sql.ts";
import { MIGRATIONS as INBOX } from "../src/inbox/inbox-domain.ts";
import type { NetworkDomain } from "../src/network/network-domain.ts";
import type { ProjectDomain } from "../src/projects/projects-domain.ts";
import * as ProjectsSql from "../src/projects/projects-sql.ts";
import { MIGRATIONS as REPO } from "../src/repo/repo-domain.ts";
import { MIGRATIONS as RUNNER_QUEUE } from "../src/runner-queue/runner-queue-domain.ts";
import { MIGRATIONS as TENANT } from "../src/tenant/tenant-domain.ts";

/** Rows one call cost: all of them, and those spent on the schema itself. */
interface Rows {
  readonly read: number;
  readonly written: number;
  readonly schemaRead: number;
  readonly schemaWritten: number;
}

const SCHEMA = /\b(_migrations|_schema|sqlite_master)\b/;

/**
 * Count the rows `fn` costs, every statement through SqlStorage.exec while it runs: each cursor's
 * rows are summed after `fn` returns, once they've been read (rowsRead grows as a cursor is).
 */
function metered(sql: SqlStorage, fn: () => void): Rows {
  const proto = Object.getPrototypeOf(sql) as {
    exec: (query: string, ...bindings: unknown[]) => unknown;
  };
  const exec = proto.exec;
  const seen: {
    query: string;
    cursor: { rowsRead: number; rowsWritten: number };
  }[] = [];
  proto.exec = function (this: unknown, query: string, ...bindings: unknown[]) {
    const cursor = exec.call(this, query, ...bindings) as {
      rowsRead: number;
      rowsWritten: number;
    };
    seen.push({ query, cursor });
    return cursor;
  };
  try {
    fn();
  } finally {
    proto.exec = exec;
  }
  let read = 0;
  let written = 0;
  let schemaRead = 0;
  let schemaWritten = 0;
  for (const { query, cursor } of seen) {
    read += cursor.rowsRead;
    written += cursor.rowsWritten;
    if (SCHEMA.test(query)) {
      schemaRead += cursor.rowsRead;
      schemaWritten += cursor.rowsWritten;
    }
  }
  return { read, written, schemaRead, schemaWritten };
}

/** The tables an object has. */
const tables = (sql: SqlStorage): number =>
  sql
    .exec<{ n: number }>(
      "SELECT count(*) AS n FROM sqlite_master WHERE type = 'table'",
    )
    .one().n;

/**
 * A Domain whose every request starts with initContext: Repo's, Tenant's and Inbox's take the unit's
 * directory Reads; RunnerQueue's takes none and leaves it unread.
 */
interface Initiated {
  initContext(directory: Reads): unknown;
  readonly schema: { built(): boolean; build(): void; forget(): void };
}

let next = 0;

/** Run `fn` in the object `stub` names, as the Domain it is (each KINDS class has both members). */
const inObject = (
  stub: DurableObjectStub,
  fn: (instance: Initiated, state: DurableObjectState) => void,
): Promise<void> =>
  runInDurableObject(stub, (instance: unknown, state: DurableObjectState) =>
    fn(instance as Initiated, state),
  );

/** Each kind of object with an initContext, by its binding and its class's migrations. */
const KINDS: readonly {
  readonly kind: string;
  readonly stub: (name: string) => DurableObjectStub;
  readonly list: readonly Migration[];
}[] = [
  {
    kind: "Repo",
    stub: (n) => env.RepoDomain.getByName(n),
    list: REPO,
  },
  {
    kind: "Tenant",
    stub: (n) => env.TenantDomain.getByName(n),
    list: TENANT,
  },
  {
    kind: "Inbox",
    stub: (n) => env.InboxDomain.getByName(n),
    list: INBOX,
  },
  {
    kind: "RunnerQueue",
    stub: (n) => env.RunnerQueueDomain.getByName(n),
    list: RUNNER_QUEUE,
  },
];

describe("the schema, once per wake", () => {
  for (const { kind, stub, list } of KINDS) {
    it(`${kind}: a wake reads 1 row, a request after it 0, and neither writes`, async () => {
      next += 1;
      await inObject(
        stub("floor-" + kind + String(next)),
        (instance: Initiated, state: DurableObjectState) => {
          const sql = state.storage.sql;
          instance.schema.build();
          // A new wake of the same object: what's in memory is gone.
          instance.schema.forget();
          const wake = metered(sql, () =>
            instance.initContext(reads(env.directory)),
          );
          const request = metered(sql, () =>
            instance.initContext(reads(env.directory)),
          );
          const again = metered(sql, () =>
            instance.initContext(reads(env.directory)),
          );
          console.log(
            `[floor-schema] ${kind}: wake ${JSON.stringify(wake)}, request ${JSON.stringify(request)}`,
          );
          expect(wake.schemaRead).toBe(1);
          expect(wake.schemaWritten).toBe(0);
          expect(request.schemaRead).toBe(0);
          expect(request.schemaWritten).toBe(0);
          expect(again).toEqual(request);
          // ≤ 2 R of overhead a request: here, its entity row alone (none in this object).
          expect(request.read).toBeLessThanOrEqual(2);
          expect(request.written).toBe(0);
        },
      );
    });

    it(`${kind}: an object nobody constructed builds nothing and writes nothing`, async () => {
      next += 1;
      await inObject(
        stub("stray-" + kind + String(next)),
        (instance: Initiated, state: DurableObjectState) => {
          const sql = state.storage.sql;
          const stray = metered(sql, () =>
            instance.initContext(reads(env.directory)),
          );
          console.log(`[floor-schema] ${kind} stray: ${JSON.stringify(stray)}`);
          expect(instance.initContext(reads(env.directory))).toBeUndefined();
          expect(stray.written).toBe(0);
          expect(tables(sql)).toBe(0);
        },
      );
    });

    it(`${kind}: a moved version applies what's new once, then reads 1 row a wake`, async () => {
      next += 1;
      await inObject(
        stub("moved-" + kind + String(next)),
        (instance: Initiated, state: DurableObjectState) => {
          const sql = state.storage.sql;
          // An object that stopped before its last migration: all the others, and no version row.
          applyAspectMigrations(state.storage, list.slice(0, -1));
          const last = list.at(-1);
          const has = (m: Migration | undefined): boolean =>
            m !== undefined &&
            sql
              .exec(
                "SELECT 1 FROM _migrations WHERE aspect = ? AND version = ?",
                m.aspect,
                m.version,
              )
              .toArray().length > 0;
          expect(has(last)).toBe(false);
          instance.schema.forget();
          instance.initContext(reads(env.directory));
          expect(has(last)).toBe(true);
          instance.schema.forget();
          const wake = metered(sql, () =>
            instance.initContext(reads(env.directory)),
          );
          expect(wake.schemaRead).toBe(1);
          expect(wake.schemaWritten).toBe(0);
        },
      );
    });
  }
});

/**
 * A list's newest entry that isn't its aspect's first, and the list without it: what an older githost
 * would have run. An aspect's first entry folds in the ones before it, so its name isn't compared.
 */
function newestCompared(list: readonly Migration[]): {
  readonly last: Migration;
  readonly before: readonly Migration[];
} {
  const newest = new Map<string, Migration>();
  for (const m of list) newest.set(m.aspect, m);
  const last = [...newest.values()]
    .filter((m) =>
      list.some((o) => o.aspect === m.aspect && o.version < m.version),
    )
    .at(-1);
  if (last === undefined) throw new Error("no aspect with two migrations");
  return { last, before: list.filter((m) => m !== last) };
}

describe("a migration's name, once recorded", () => {
  it("throws where the code has another name at a recorded version, rather than skip it", async () => {
    next += 1;
    await inObject(
      env.TenantDomain.getByName("named-" + String(next)),
      (_instance: Initiated, state: DurableObjectState) => {
        const sql = state.storage.sql;
        // An object an older githost made, every migration but one aspect's newest.
        const { last, before } = newestCompared(TENANT);
        applyAspectMigrations(state.storage, before);
        // As two branches' same number would have it: the last one, recorded under another name.
        sql.exec(
          "INSERT INTO _migrations (aspect, version, name, at) VALUES (?, ?, ?, 0)",
          last.aspect,
          last.version,
          "another",
        );
        expect(() => applyAspectMigrations(state.storage, TENANT)).toThrow(
          `migrations: ${last.aspect} version ${String(last.version)} is recorded here as another, and this code has ${last.name}`,
        );
        // The same names apply as before: nothing new, nothing thrown.
        sql.exec(
          "UPDATE _migrations SET name = ? WHERE aspect = ? AND version = ?",
          last.name,
          last.aspect,
          last.version,
        );
        expect(applyAspectMigrations(state.storage, TENANT)).toEqual([]);
      },
    );
  });

  it("leaves a person's export in progress open: dropping it would put nothing right", async () => {
    next += 1;
    await inObject(
      env.RepoDomain.getByName("named-export-" + String(next)),
      (_instance: Initiated, state: DurableObjectState) => {
        const sql = state.storage.sql;
        const { last, before } = newestCompared(REPO);
        applyAspectMigrations(state.storage, before);
        sql.exec(
          "INSERT INTO exports (export_id, manifest, tops, until) VALUES ('e1', '{}', '{}', ?)",
          Date.now() + 3_600_000,
        );
        sql.exec(
          "INSERT INTO _migrations (aspect, version, name, at) VALUES (?, ?, ?, 0)",
          last.aspect,
          last.version,
          "another",
        );
        expect(() => migrateUnderExport(state.storage, REPO)).toThrow(
          MigrationNameError,
        );
        expect(ExportSql.hasSnapshot(sql)).toBe(true);
      },
    );
  });

  it("doesn't compare an aspect's first entry, which folds in the migrations before it", async () => {
    next += 1;
    await inObject(
      env.InboxDomain.getByName("named-folded-" + String(next)),
      (_instance: Initiated, state: DurableObjectState) => {
        const sql = state.storage.sql;
        applyAspectMigrations(state.storage, INBOX);
        // As githost.ai's objects have it: the first entry's number, under the last name folded in.
        const first = INBOX[0];
        if (first === undefined) throw new Error("no migrations");
        sql.exec(
          "UPDATE _migrations SET name = 'folded-in' WHERE aspect = ? AND version = ?",
          first.aspect,
          first.version,
        );
        expect(applyAspectMigrations(state.storage, INBOX)).toEqual([]);
      },
    );
  });
});

describe("objects with no initContext", () => {
  it("Project: nobody made it, so a request finds no schema and builds none", async () => {
    next += 1;
    const stub = env.ProjectDomain.getByName(
      "p" + String(900_000 + next),
    ) as DurableObjectStub<ProjectDomain>;
    await runInDurableObject(
      stub,
      (instance: ProjectDomain, state: DurableObjectState) => {
        const sql = state.storage.sql;
        const stray = metered(sql, () => instance.schema.built());
        expect(instance.schema.built()).toBe(false);
        expect(stray.written).toBe(0);
        expect(tables(sql)).toBe(0);
        instance.schema.build();
        instance.schema.forget();
        const wake = metered(sql, () => instance.schema.built());
        const request = metered(sql, () => instance.schema.built());
        console.log(
          `[floor-schema] Project: wake ${JSON.stringify(wake)}, request ${JSON.stringify(request)}`,
        );
        expect(wake).toEqual({
          read: 1,
          written: 0,
          schemaRead: 1,
          schemaWritten: 0,
        });
        expect(request.read + request.written).toBe(0);
      },
    );
  });

  it("Network: a read of one nothing was borrowed in writes nothing; a write builds it", async () => {
    next += 1;
    const stub = env.NetworkDomain.getByName(
      "n" + String(900_000 + next),
    ) as DurableObjectStub<NetworkDomain>;
    await runInDurableObject(
      stub,
      (instance: NetworkDomain, state: DurableObjectState) => {
        const sql = state.storage.sql;
        const stray = metered(sql, () => instance.schema.built());
        expect(stray.written).toBe(0);
        expect(tables(sql)).toBe(0);
        instance.schema.build();
        instance.schema.forget();
        const wake = metered(sql, () => instance.schema.built());
        const request = metered(sql, () => instance.schema.built());
        console.log(
          `[floor-schema] Network: wake ${JSON.stringify(wake)}, request ${JSON.stringify(request)}`,
        );
        expect(wake.read).toBe(1);
        expect(request.read + request.written).toBe(0);
      },
    );
  });
});

describe("two schemas in one object (a keys object's keys and codespace secrets)", () => {
  it("keeps a version row each: neither rebuilds the other, nor builds where only the other is", async () => {
    next += 1;
    await runInDurableObject(
      env.KeysDomain.getByName("r" + String(800_000 + next)),
      (_instance: unknown, state: DurableObjectState) => {
        const sql = state.storage.sql;
        const keysList = [...AuditSql.migrations, ...KeysSql.migrations];
        const codespacesList = [
          ...CodespacesSql.migrations(() => ({
            kind: "repository",
            repoId: 800_000 + next,
          })),
          ...CodespacesClaudeSql.migrations,
        ];
        new Schema(state.storage, keysList, { name: "keys" }).build();
        // Only the keys are here: the codespaces' schema isn't, and asking builds nothing.
        const before = tables(sql);
        const absent = new Schema(state.storage, codespacesList, {
          name: "codespaces",
        });
        const asked = metered(sql, () => absent.built());
        expect(absent.built()).toBe(false);
        expect(asked.written).toBe(0);
        expect(tables(sql)).toBe(before);
        absent.build();
        // A new wake of each: one row read apiece, nothing written.
        for (const [name, list] of [
          ["keys", keysList],
          ["codespaces", codespacesList],
        ] as const) {
          const woke = new Schema(state.storage, list, { name });
          const wake = metered(sql, () => woke.built());
          expect(wake).toEqual({
            read: 1,
            written: 0,
            schemaRead: 1,
            schemaWritten: 0,
          });
        }
      },
    );
  });
});

describe("a Project's charts, made again so one may be over time (projects/24)", () => {
  it("keeps every chart saved before, number and all, and holds no half-made one", async () => {
    next += 1;
    await runInDurableObject(
      env.ProjectDomain.getByName("p" + String(900_000 + next)),
      (_instance: unknown, state: DurableObjectState) => {
        const sql = state.storage.sql;
        const upTo = (version: number) =>
          ProjectsSql.migrations.filter((m) => m.version <= version);
        applyAspectMigrations(state.storage, upTo(23));
        const layouts = [
          "bar",
          "column",
          "stacked_bar",
          "stacked_column",
          "line",
        ];
        // Numbers with gaps, as deleting some leaves; each part set and not.
        layouts.forEach((layout, i) =>
          sql.exec(
            "INSERT INTO charts VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
            3 * i + 2,
            "Chart " + String(i),
            layout,
            i + 1,
            i % 2 === 0 ? null : 7,
            i % 3 === 0 ? null : 8,
            i % 2 === 0 ? "is:open" : null,
            100 + i,
            200 + i,
          ),
        );
        const stored = () =>
          sql
            .exec(
              "SELECT number, name, layout, x_field, group_field, sum_field, filter, created_at, updated_at FROM charts ORDER BY number",
            )
            .toArray();
        const before = stored();
        applyAspectMigrations(state.storage, upTo(24));
        expect(stored()).toEqual(before);
        // Read as today's code reads them, every migration since applied (a chart's measure is
        // projects/29's, a sum for each kept).
        applyAspectMigrations(state.storage, ProjectsSql.migrations);
        expect(ProjectsSql.selectCharts(sql)).toEqual(
          before.map((r) => ({
            kind: "field",
            number: r["number"],
            name: r["name"],
            layout: r["layout"],
            xField: r["x_field"],
            groupField: r["group_field"],
            sumField: r["sum_field"],
            measure: "sum",
            filter: r["filter"],
          })),
        );
        expect(
          sql
            .exec("SELECT name FROM sqlite_master WHERE name LIKE 'charts%'")
            .toArray(),
        ).toEqual([{ name: "charts" }]);

        const put = (parts: string, values: string) => () =>
          sql.exec(
            `INSERT INTO charts (name, created_at, updated_at, ${parts}) VALUES ('x', 1, 1, ${values})`,
          );
        for (const [parts, values] of [
          ["x_field", "1"],
          ["layout", "'bar'"],
          ["sum_field", "1"],
          ["x_field, layout, time_range", "1, 'bar', '2w'"],
          ["x_field, layout, time_from", "1, 'bar', 5"],
          ["time_range, layout", "'2w', 'bar'"],
          ["time_range, group_field", "'2w', 1"],
          ["time_range, time_from", "'2w', 5"],
          ["time_range, time_to", "'max', 5"],
          ["time_from, time_to", "1, 5"],
          ["time_range, time_from, time_to", "'custom', 6, 5"],
          ["time_range", "'1y'"],
          ["time_range", "'custom'"],
        ] as const)
          expect(put(parts, values), `${parts}: ${values}`).toThrow(/CHECK/);
        for (const [parts, values] of [
          ["time_range", "'2w'"],
          ["time_range, time_to", "'custom', 5"],
          ["time_range, time_from, time_to, sum_field", "'custom', 5, 5, 1"],
        ] as const)
          expect(put(parts, values), `${parts}: ${values}`).not.toThrow();
      },
    );
  });
});

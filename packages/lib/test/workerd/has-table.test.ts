// src/migrate.ts hasTable against a real Durable Object's SQL: what it answers, and that the answer
// doesn't grow with the schema, since a Project's alarm asks it on every wake.
import { env, runInDurableObject } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { hasTable } from "../../src/migrate.ts";

describe("hasTable", () => {
  it("finds a table or a virtual table by name, and nothing else", async () => {
    const stub = env.LIB_TEST_OBJECT.getByName("has-table-names");
    await runInDurableObject(stub, (_instance, state) => {
      const sql = state.storage.sql;
      sql.exec("CREATE TABLE plain (a, b)");
      sql.exec("CREATE INDEX plain_a ON plain (a)");
      sql.exec("CREATE VIRTUAL TABLE words USING fts5(body)");
      expect(hasTable(sql, "plain")).toBe(true);
      expect(hasTable(sql, "words")).toBe(true);
      expect(hasTable(sql, "absent")).toBe(false);
      expect(hasTable(sql, "plain_a")).toBe(false);
      expect(hasTable(sql, "pla%")).toBe(false);
    });
  });

  it("reads the same few rows however many tables the object has", async () => {
    const stub = env.LIB_TEST_OBJECT.getByName("has-table-rows");
    await runInDurableObject(stub, (_instance, state) => {
      const sql = state.storage.sql;
      const cursors: { readonly rowsRead: number }[] = [];
      const metered = new Proxy(sql, {
        get: (target, name) =>
          name === "exec"
            ? (query: string, ...args: (string | number)[]) => {
                const cursor = target.exec(query, ...args);
                cursors.push(cursor);
                return cursor;
              }
            : (Reflect.get(target, name, target) as unknown),
      });
      const read = (name: string): number => {
        cursors.length = 0;
        hasTable(metered, name);
        return cursors.reduce((n, c) => n + c.rowsRead, 0);
      };
      const few = [read("absent"), read("t0")];
      for (let i = 0; i < 200; i++)
        sql.exec(`CREATE TABLE t${String(i)} (a, b, c)`);
      expect([read("absent"), read("t0")]).toEqual(few);
    });
  });
});

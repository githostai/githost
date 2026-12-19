// Not for main: how long a request waits while a rewrite's roots are compared (githost/program#192).
import { runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import type { DurableObjectStub } from "@cloudflare/workers-types";
import { expect, it } from "vitest";
import * as ReclaimOps from "../src/packs/reclaim-ops.ts";
import type { RepoDomain } from "../src/repo/repo-domain.ts";
import { noEngine } from "./fixtures/engine-fake.ts";
import { TEST_KEYS } from "./keys.ts";
import { testSeal } from "./seal.ts";

const SHAPES = [
  [9901, 20_000, "refs"],
  [9902, 200_000, "refs"],
  [9903, 20_000, "mixed"],
  [9904, 200_000, "mixed"],
] as const;

for (const [repoId, roots, shape] of SHAPES)
  it(`compares ${String(roots)} roots (${shape})`, { timeout: 900_000 }, async () => {
    const stub = env.RepoDomain.getByName("r" + String(repoId)) as DurableObjectStub<RepoDomain>;
    await runInDurableObject(stub, (instance: RepoDomain) => {
      instance.ports = {
        ...instance.portsOf(),
        engine: {
          ...noEngine,
          async putRoots(_granted, _key, body) {
            await new Response(body).arrayBuffer();
          },
        },
      };
    });
    const seal = await testSeal({
      iss: "repo",
      key: TEST_KEYS.repoPrivate,
      sub: { kind: "service", purpose: "construct", anonymous: true },
    });
    const made = await stub.fetch("https://repo/", {
      method: "POST",
      headers: { authorization: "Bearer " + seal, "content-type": "application/json" },
      body: JSON.stringify({ repoId, ownerId: 11, tenantId: 11, name: "m" + String(repoId), visibility: "public" }),
    });
    expect(made.status).toBe(201);
    await runInDurableObject(stub, async (instance: RepoDomain) => {
      const c = instance.initContext();
      if (c === undefined) throw new Error("not constructed");
      const n = "WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < ?1)";
      // Spread over the whole range, as real ids are.
      const id = (salt: number): string =>
        `printf('%08x%032x', (i * 2654435761 + ${String(salt)}) % 4294967296, i * 8 + ${String(salt)})`;
      c.storage.transactionSync(() => {
        const each = shape === "refs" ? roots : roots / 4;
        c.sql.exec(`${n} INSERT INTO refs (name, oid, peeled) SELECT 'refs/heads/b' || i, ${id(0)}, NULL FROM n`, each);
        if (shape === "mixed") {
          c.sql.exec(`${n} INSERT INTO kept_tips (ref, oid, peeled, at) SELECT 'refs/heads/b' || i, ${id(1)}, NULL, 1 FROM n`, each);
          c.sql.exec(
            `${n} INSERT INTO pulls (number, head_ref, head_oid, head_repo_id, base_ref, base_oid, merged_oid, act) SELECT i, 'b' || i, ${id(2)}, ${String(repoId)}, 'main', ${id(0)}, ${id(3)}, 0 FROM n`,
            each,
          );
        }
      });
      for (;;) if ((await ReclaimOps.copyRoots(c)).done) break;
      const cursors: { rowsRead: number }[] = [];
      const sql = new Proxy(c.sql, {
        get: (target, key, receiver) =>
          key === "exec"
            ? (query: string, ...bindings: unknown[]) => {
                const cursor = target.exec(query, ...bindings);
                cursors.push(cursor);
                return cursor;
              }
            : (Reflect.get(target, key, receiver) as unknown),
      });
      for (let run = 0; run < 3; run++) {
        cursors.length = 0;
        const state = { over: false };
        const waits: number[] = [];
        const others = (async () => {
          while (!state.over) {
            const t = Date.now();
            await scheduler.wait(0);
            waits.push(Date.now() - t);
          }
        })();
        await scheduler.wait(5);
        const t0 = Date.now();
        const wrong = await ReclaimOps.wrongRoots({ ...c, sql });
        await scheduler.wait(0);
        const took = Date.now() - t0;
        state.over = true;
        await others;
        expect(wrong).toEqual([]);
        console.log(
          `COMPARE ${JSON.stringify({ shape, roots, run, longestWaitMs: Math.max(...waits), tookMs: took, rowsRead: cursors.reduce((a, r) => a + r.rowsRead, 0), pages: Math.ceil(roots / 2048) })}`,
        );
      }
    });
  });

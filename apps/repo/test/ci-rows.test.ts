// What CI's lists read for a page, held to the ceilings their routes declare: a base, and so much for
// each item.
import { runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import type {
  DurableObjectState,
  DurableObjectStub,
  SqlStorage,
} from "@cloudflare/workers-types";
import { describe, expect, it } from "vitest";
import * as Acts from "../src/acts/acts.ts";
import { CI_ROUTES } from "../src/ci/ci-routes.ts";
import * as CiRunsSql from "../src/ci/ci-runs-sql.ts";
import * as CiSql from "../src/ci/ci-sql.ts";
import type { RepoDomain } from "../src/repo/repo-domain.ts";
import type * as Repo from "../src/repo/repo.ts";
import { TEST_KEYS } from "./keys.ts";
import { rowsOf } from "./rows-of.ts";
import { testSeal } from "./seal.ts";

const HEAD = "a".repeat(40);
/** Now: annotations older than the retention aren't shown. */
const AT = Date.now();
const RUNS = 1200;
const CHECKS = 150;
const ANNOTATED = 120;
const person: Repo.Actor = { accountId: 11, ownerId: null };

/** What every request reads before its route's own work. */
const REQUEST = 5;

async function world(name: string): Promise<DurableObjectStub<RepoDomain>> {
  const stub = env.RepoDomain.getByName(name) as DurableObjectStub<RepoDomain>;
  const seal = await testSeal({
    iss: "repo",
    key: TEST_KEYS.repoPrivate,
    sub: { kind: "service", purpose: "construct", anonymous: true },
  });
  const made = await stub.fetch("https://repo/", {
    method: "POST",
    headers: { authorization: "Bearer " + seal },
    body: JSON.stringify({
      repoId: 1,
      ownerId: 11,
      tenantId: 11,
      name,
      visibility: "public",
    }),
  });
  expect(made.status).toBe(201);
  await runInDurableObject(stub, (_i: RepoDomain, state: DurableObjectState) =>
    state.storage.transactionSync(() => {
      seed(state.storage.sql);
    }),
  );
  return stub;
}

/** Runs of one workflow, and one commit's checks, the first of them with a page and more of annotations. */
function seed(sql: SqlStorage): void {
  const { workflowId } = CiRunsSql.registerWorkflow(
    sql,
    1,
    { path: ".githost/workflows/ci.yml", name: "CI" },
    AT,
  );
  for (let i = 0; i < RUNS; i++)
    CiRunsSql.insertRun(
      sql,
      1,
      {
        workflowId,
        title: null,
        event: "push",
        headOid: "b".repeat(40),
        headBranch: "main",
        actor: person,
        triggeringActor: person,
        status: "queued",
        pulls: [],
        act: Acts.NOBODY,
        noSecrets: null,
      },
      AT,
    );
  for (let i = 1; i <= CHECKS; i++) {
    const check = CiSql.insertCheck(
      sql,
      1,
      {
        kind: "check",
        headOid: HEAD,
        headBranch: null,
        name: "check " + String(i),
        creator: person,
        status: "completed",
        conclusion: i % 3 === 0 ? "failure" : "success",
        detailsUrl: null,
        externalId: null,
        startedAt: null,
        completedAt: AT,
        output: null,
      },
      AT,
    );
    if (i > 1) continue;
    CiSql.appendAnnotations(
      sql,
      check.checkId,
      Array.from({ length: ANNOTATED }, (_, n) => ({
        path: "src/a.ts",
        startLine: n + 1,
        endLine: n + 1,
        level: "warning" as const,
        message: "note " + String(n),
      })),
      AT,
    );
  }
}

/** The rows `path` declares for `items` of them. */
function allowed(path: string, items: number): number {
  const rows = CI_ROUTES.find(
    (r) => r.method === "GET" && r.path === path,
  )?.rows;
  if (rows?.each === undefined) throw new Error(path + " declares no each");
  expect(items).toBeLessThanOrEqual(rows.each.most);
  return REQUEST + rows.read + rows.each.read * items;
}

describe("the rows CI's lists read", () => {
  it("is held for each item of the page, or of the one commit", async () => {
    const stub = await world("ci-rows-lists");
    const at = "/ci/commits/" + HEAD;
    const uses: readonly [url: string, path: string, items: number][] = [
      ["/ci/runs?limit=30", "/ci/runs", 30],
      ["/ci/runs?limit=30&skip=1100", "/ci/runs", 1130],
      ["/ci/runs?limit=30&branch=main&event=push", "/ci/runs", 1000],
      ["/ci/runs?limit=30&branch=main&event=schedule", "/ci/runs", 1000],
      ["/ci/workflows/1/runs?limit=30", "/ci/workflows/:id(\\d+)/runs", 30],
      [
        "/ci/checks/1/annotations?limit=100",
        "/ci/checks/:id(\\d+)/annotations",
        100,
      ],
      [at + "/annotations", "/ci/commits/:oid/annotations", ANNOTATED + CHECKS],
      [
        at + "/annotations?path=src/none.ts",
        "/ci/commits/:oid/annotations",
        ANNOTATED + CHECKS,
      ],
      [at + "/checks?limit=100", "/ci/commits/:oid/checks", CHECKS],
      [at + "/checks?limit=100&order=state", "/ci/commits/:oid/checks", CHECKS],
      [at + "/rollup?limit=100", "/ci/commits/:oid/rollup", CHECKS],
    ];
    // The annotations are there to be read: an expired one would cost nothing.
    for (const [url, n] of [
      ["/ci/checks/1/annotations?limit=100", 100],
      [at + "/annotations", ANNOTATED],
    ] as const) {
      const res = await stub.fetch("https://repo" + url);
      const { items } = await res.json<{ items: unknown[] }>();
      expect([url, items.length]).toEqual([url, n]);
    }
    const over: string[] = [];
    for (const [url, path, items] of uses) {
      let status = 0;
      const { read, written } = await rowsOf(stub, async () => {
        const res = await stub.fetch("https://repo" + url);
        status = res.status;
        await res.text();
      });
      expect([url, status, written]).toEqual([url, 200, 0]);
      const most = allowed(path, items);
      if (read > most)
        over.push(`${url}: ${String(read)} read, ${String(most)} allowed`);
    }
    expect(over).toEqual([]);
  });
});
